import { alreadyInLibrary, summarizeMessages } from '../engines/queuemsg.ts';
import { dropFrom, duty, fromSite, rememberedSite, siteIndexer, siteTracker } from '../sites/index.ts';
import { noteHandPick } from '../engines/stuck.ts';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import type { Discovery } from '../discovery/discovery.ts';
import { imdbRating } from '../discovery/imdb.ts';
import { rankByTitle } from '../discovery/rank.ts';
import { hebrew, TMDB_IMAGE } from '../discovery/tmdb.ts';
import { hebrewFor } from '../discovery/hebrew.ts';
import { engineFacts, titleFacts } from '../discovery/facts.ts';
import { addMovie, addShow, markMetadataDown, metadataDown, seriesDvd, setSeriesDvd, type TvMonitor } from '../engines/library.ts';
import type { Db } from '../db.ts';
import type { ManualPriority } from '../engines/priority.ts';
import { libraryLanguages, type StateStore } from '../discovery/candidates.ts';
import { manualNotDone, manualSent } from '../engines/manualimport.ts';
import { placedHolds, placedOpen } from '../engines/placebytitle.ts';
import { waitingFor } from '../engines/seasonwait.ts';
import type { SecretsStore } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import { HttpError } from '../engines/http.ts';
import { EngineSilent, SilentEngines, type EngineName, type PageAsk } from '../engines/quick.ts';
import { KeptAnswers, marked, type Judged, type Served } from '../engines/kept.ts';
import { comingUp } from '../system/health.ts';
import { anyMovedLately, movedLately } from '../system/movedlately.ts';
import { NoRoomError, noRoomBody, roomForGrab } from '../engines/roomcheck.ts';
import { diskOfContainerPath } from '../notify/imports.ts';
import { etaSpan } from '../engines/timeleft.ts';

type Kind = 'movie' | 'tv';

interface ArrImage { coverType: string; remoteUrl?: string; url?: string }
interface Quality { quality: { name: string; resolution?: number } }
interface MediaInfo { videoDynamicRangeType?: string; videoCodec?: string; audioCodec?: string; audioChannels?: number; subtitles?: string; audioLanguages?: string }
interface ArrItem {
  id?: number;
  title: string;
  year: number;
  overview?: string;
  imdbId?: string;
  tmdbId?: number;
  tvdbId?: number;
  images?: ArrImage[];
  remotePoster?: string;
  ratings?: { imdb?: { value: number; votes: number }; value?: number; votes?: number };
  genres?: string[];
  runtime?: number;
  network?: string;
  status?: string;
  certification?: string;
  monitored?: boolean;
  seasons?: { seasonNumber: number; monitored: boolean; statistics?: { episodeFileCount: number; episodeCount: number; totalEpisodeCount: number; sizeOnDisk: number } }[];
  hasFile?: boolean;
  sizeOnDisk?: number;
  digitalRelease?: string;
  physicalRelease?: string;
  inCinemas?: string;
  firstAired?: string;
  previousAiring?: string;
  added?: string;
  movieFile?: { id: number; relativePath: string; size: number; quality: Quality; mediaInfo?: MediaInfo; dateAdded: string };
  statistics?: { episodeFileCount?: number; episodeCount?: number; totalEpisodeCount?: number; sizeOnDisk?: number };
  [k: string]: unknown;
}

/**
 * `unknown`: a search result the library could not be asked about just now: no status is shown. With an id
 * it is in the library (only what is on disk is not known); without one, nobody knows whether it is there.
 */
export type ItemStatus = 'downloaded' | 'partial' | 'downloading' | 'wanted' | 'not_in_library' | 'unknown';

/**
 * What the Movies and TV lists keep (engines/kept.ts) and write to disk across a restart (engines/keptdisk.ts): a
 * change here changes its shape (engines/keptshape.ts).
 */
export type LibraryListKept = { list: (LibraryItem & { noHebrewSubs?: boolean })[]; notKnown: string[] };

export interface LibraryItem {
  kind: Kind;
  id: number | null;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  title: string;
  year: number;
  overview: string;
  poster: string | null;
  fanart: string | null;
  imdbRating: number | null;
  imdbVotes: number | null;
  imdbUrl: string | null;
  genres: string[];
  network?: string;
  inLibrary: boolean;
  downloaded: boolean;
  status: ItemStatus;
  quality: string | null;
  sizeOnDisk: number;
  episodes?: { have: number; total: number };
  progress?: number;
  /** In the library and whole (a film's file, every episode of a show), with another version in the download queue. */
  upgrading?: boolean;
  titleHe?: string | null;
  overviewHe?: string | null;
  releaseDate?: string | null;
  addedAt?: string | null;
  /** The two list answers only: TMDB's code of the language the title was made in, null when not known. */
  originalLanguage?: string | null;
}

const image = (i: ArrItem, type: string) => {
  const img = i.images?.find((x) => x.coverType === type);
  return img?.remoteUrl ?? (type === 'poster' ? (i.remotePoster ?? null) : null);
};

interface QueueRecord {
  id: number;
  movieId?: number;
  seriesId?: number;
  episodeId?: number;
  downloadId?: string;
  title: string;
  size: number;
  sizeleft: number;
  status: string;
  trackedDownloadState?: string;
  timeleft?: string;
  quality?: Quality;
  movie?: ArrItem;
  series?: ArrItem;
  episode?: { seasonNumber: number; episodeNumber: number; title: string; hasFile?: boolean };
  errorMessage?: string;
  statusMessages?: { title: string; messages: string[] }[];
  indexer?: string;
}

const progressOf = (r: QueueRecord) => (r.size > 0 ? 1 - r.sizeleft / r.size : 0);

export type { TvMonitor };

export function movieReleaseDate(i: { year?: number; inCinemas?: string; physicalRelease?: string; digitalRelease?: string }): string | null {
  const first = [i.inCinemas, i.physicalRelease, i.digitalRelease].filter((d): d is string => typeof d === 'string' && !Number.isNaN(Date.parse(d))).sort()[0];
  if (!first) return null;
  return i.year && Number(first.slice(0, 4)) > i.year + 1 ? `${i.year}-01-01` : first;
}

/**
 * What plays now, for a removal that takes the files (B1 and B2 of "removing what plays"): each player that plays
 * something, with the TV's name and this app's page of what it plays (null when that cannot be told). `now` answers
 * null when what plays cannot be told at all (Plex not connected, or it did not answer). `stop` is the stop the TV
 * controls use. `waitMs` / `everyMs`: how long "stop and remove" looks for the players to have stopped, and how often.
 * `lookMs`: how long the one more look right before the files are taken may take (10 s); past it, it told nothing.
 * `item`: Plex's own word about the item a player plays (a film or an episode, the key of the episode's show, its
 * season and number; null or missing: Plex said nothing about it) — what a player whose page cannot be told is
 * judged by in "stop and remove".
 */
export interface PlayingSource {
  now(): Promise<PlayingTitle[] | null>;
  stop(player: string): Promise<void>;
  waitMs?: number;
  everyMs?: number;
  lookMs?: number;
}
export type PlayingTitle = {
  player: string;
  name: string;
  ratingKey: string;
  page: { kind: Kind; id: number; season?: number; episode?: number } | null;
  item?: { kind: 'movie' | 'episode'; showKey: string | null; season: number | null; episode: number | null } | null;
};

/** The stored intent of "stop and remove" (state `library.stopRemove`): saved before any player is stopped. */
export type StopRemoveIntent = { phase: 'stopping' | 'removing'; kind: Kind; id: number; episodeId?: number; title: string; players: string[]; at: number; phaseAt: number };
export const STOP_REMOVE = 'library.stopRemove';

/**
 * What plays now, from Plex (the mini player's own reading of the sessions and of the TVs CineHarbor follows), with
 * each one's page in this app, and the controls' stop. `now` answers null when Plex is not connected or did not
 * answer. Used by the removal and "stop and remove", and by the Suspicious matches card's wrong match (2.19, 7.8 I6).
 */
export function plexPlaying(secrets: SecretsStore, state: StateStore, stack: StackManager, log: (m: string) => void): PlayingSource {
  const plexNow = async () => {
    const s = secrets.get();
    if (!s.plexToken) return null;
    const { PlexClient } = await import('../plex/plex.ts');
    return new PlexClient(s.plexToken, s.plexClientId ?? 'cineharbor');
  };
  return {
    now: async () => {
      const plex = await plexNow();
      if (!plex) return null;
      const { playingTitles } = await import('../tv/remote.ts');
      return playingTitles(plex, state, stack.engines()).catch(() => null);
    },
    stop: async (player: string) => {
      const plex = await plexNow();
      if (!plex) return;
      const { control } = await import('../tv/remote.ts');
      await control(plex, state, player, 'stop', null, log);
    },
  };
}

/**
 * Where the removal, "stop and remove" and the Suspicious matches card (server.ts) get their look at what plays.
 * A member a test replaces: a test never asks a real Plex.
 */
export const whatPlays = { from: plexPlaying };

export async function libraryRoutes(app: FastifyInstance, opts: { stack: StackManager; discovery: Discovery; db: Db; priority: ManualPriority; settings: SettingsStore; secrets?: SecretsStore; state?: StateStore; searchReadMs?: number; silent?: SilentEngines; listMs?: number; playing?: PlayingSource; kept?: KeptAnswers; wantedRead?: (kind: 'movie' | 'tv', rows: unknown[]) => void; /** A show's or season's search: bring first what downloads already here have, then search the rest, in the background (engines/bringfrom.ts). */ bringSearch?: (seriesId: number, season: number | null, o?: { fresh?: boolean }) => unknown }) {
  const { stack, discovery, db, priority, settings, secrets } = opts;
  // Only for the GET routes below that a screen reads to draw itself (the lists, a title's page, Home's list): an
  // engine that is silent is not waited on by every request (engines/quick.ts). Every route that acts keeps the
  // clients' own calls.
  const ask = opts.silent ?? new SilentEngines();
  // The last good answer of each of those routes, given at once while the next is asked for (engines/kept.ts).
  // Not given (most tests): every request asks for itself, as before.
  const kept = opts.kept ?? KeptAnswers.none();
  const engineOf = (kind: Kind): EngineName => (kind === 'tv' ? 'shows' : 'films');
  /** Whether the download program answers right now (a small question); false: what it would say is not known. */
  const downloadsAnswer = async (q: PageAsk) => (await q.known('downloads', (ms) => stack.engines().qbit.transferInfo(ms))) !== null;
  /** How long a page waits for an engine's WHOLE list (a big library takes more than a small question's 5 s). */
  const LIST_MS = opts.listMs ?? 8_000;

  /** IMDb rating from the local IMDb dataset when we have it (accurate for TV too). */
  const rating = (i: ArrItem) => {
    const local = imdbRating(db, i.imdbId);
    if (local) return { value: local.rating, votes: local.votes };
    if (i.ratings?.imdb) return i.ratings.imdb;
    return null;
  };

  /** `unknown`: what is on disk is not known (a search result whose library read failed): nothing is guessed. */
  const toItem = (kind: Kind, i: ArrItem, queue: Map<number, QueueRecord[]> = new Map(), unknown = false): LibraryItem => {
    const r = rating(i);
    const q = i.id ? (queue.get(i.id) ?? []) : [];
    const stats = i.statistics ?? {};
    const have = stats.episodeFileCount ?? 0;
    // A show that is not followed (e.g. added by "Organize media" from a single old file) has no
    // monitored episodes, so Sonarr's episodeCount is just the files there: count every aired episode.
    const followed = (i as { monitored?: boolean }).monitored !== false;
    // Specials (season 0) are left out, like on the show page.
    const regular = (i.seasons ?? []).filter((x) => x.seasonNumber > 0);
    const seasonTotal = regular.length ? regular.reduce((n, x) => n + (x.statistics?.totalEpisodeCount ?? 0), 0) : (stats.totalEpisodeCount ?? 0);
    const total = followed ? (stats.episodeCount ?? 0) : Math.max(have, seasonTotal);
    // What is on disk comes only from a library record: never from a title outside the library, nor from a
    // search answer the library could not confirm (Radarr's carries the file's quality and date, but no sizes).
    const known = !!i.id && !unknown;
    // Two facts, kept apart: what is on the disk, and whether something is downloading for the title. A film that has
    // its file, or a show with every episode, is "in the library" also while another version waits in the queue
    // (`upgrading`): it can be watched. Until then the queue decides, as before.
    const whole = known && (kind === 'movie' ? !!i.hasFile : total > 0 && have >= total);
    const upgrading = q.length > 0 && whole;
    let status: ItemStatus;
    if (q.length && !whole) status = 'downloading';
    else if (unknown) status = 'unknown';
    else if (!i.id) status = 'not_in_library';
    else if (kind === 'movie') status = i.hasFile ? 'downloaded' : 'wanted';
    else status = have === 0 ? 'wanted' : have < total ? 'partial' : 'downloaded';
    return {
      kind,
      id: i.id ?? null,
      tmdbId: i.tmdbId,
      tvdbId: i.tvdbId,
      imdbId: i.imdbId,
      title: i.title,
      year: i.year,
      overview: i.overview ?? '',
      poster: image(i, 'poster'),
      fanart: image(i, 'fanart'),
      imdbRating: r?.value ?? null,
      imdbVotes: r?.votes ?? null,
      imdbUrl: i.imdbId ? `https://www.imdb.com/title/${i.imdbId}/` : null,
      genres: i.genres ?? [],
      network: i.network,
      inLibrary: !!i.id,
      downloaded: known && (kind === 'movie' ? !!i.hasFile : have > 0),
      status,
      ...(upgrading ? { upgrading: true } : {}),
      quality: known ? (i.movieFile?.quality.quality.name ?? null) : null,
      sizeOnDisk: known ? (i.sizeOnDisk ?? stats.sizeOnDisk ?? 0) : 0,
      // For sorting: when it came out (a show: its latest episode), and when it reached the library.
      // A movie: its first release — old films get new digital/4K release dates decades later, so a
      // date far after the movie's year is not used.
      releaseDate: (kind === 'movie' ? movieReleaseDate(i) : (i.previousAiring ?? i.firstAired)) ?? (i.year ? `${i.year}-01-01` : null),
      addedAt: known ? ((kind === 'movie' ? i.movieFile?.dateAdded : null) ?? i.added ?? null) : null,
      ...(kind === 'tv' && known ? { episodes: { have, total } } : {}),
      ...(q.length ? { progress: q.reduce((a, x) => a + progressOf(x), 0) / q.length } : {}),
    };
  };

  const queueMap = (kind: Kind, records: QueueRecord[]) => {
    const map = new Map<number, QueueRecord[]>();
    for (const r of records) {
      const id = kind === 'movie' ? r.movieId : r.seriesId;
      if (id) map.set(id, [...(map.get(id) ?? []), r]);
    }
    return map;
  };
  const queueBy = async (kind: Kind) => {
    const e = stack.engines();
    const res =
      kind === 'movie'
        ? await e.radarr.get<{ records: QueueRecord[] }>('/queue?pageSize=2000', 60_000).catch(() => ({ records: [] }))
        : await e.sonarr.get<{ records: QueueRecord[] }>('/queue?pageSize=2000', 60_000).catch(() => ({ records: [] }))
    return queueMap(kind, res.records);
  };
  /** The same for a page: within the page's limit, and null (not known, never "nothing downloading") when the engine is silent. */
  const pageQueue = async (kind: Kind, q: PageAsk) => {
    const e = stack.engines();
    const res = await q.known(engineOf(kind), (ms) => (kind === 'movie' ? e.radarr : e.sonarr).get<{ records: QueueRecord[] }>('/queue?pageSize=2000', ms));
    return res ? queueMap(kind, res.records) : null;
  };

  /** Hebrew title/overview + backdrop from TMDB, when a key is configured. */
  const tmdbExtra = async (kind: Kind, tmdbId?: number) => {
    const tmdb = discovery.tmdb();
    if (!tmdb || !tmdbId) return null;
    try {
      const d = kind === 'movie' ? await tmdb.movie(tmdbId) : await tmdb.show(tmdbId);
      const he = hebrew(d.translations);
      return { titleHe: he.title, overviewHe: he.overview, overviewEn: d.overview || null, backdrop: d.backdrop_path ? `${TMDB_IMAGE}/original${d.backdrop_path}` : null, facts: titleFacts(kind, d as unknown as Record<string, unknown>) };
    } catch {
      return null;
    }
  };

  /** Adds Hebrew title/summary (TMDB, cached) when descriptions are set to Hebrew. */
  const withHebrew = async (kind: Kind, list: { item: LibraryItem; tmdbId?: number }[]) => {
    if (settings.get().contentLanguage !== 'he') return list.map((x) => x.item);
    const he = await hebrewFor(db, discovery.tmdb(), kind, list.map((x) => x.tmdbId));
    return list.map(({ item, tmdbId }) => ({ ...item, ...(tmdbId ? he.get(tmdbId) : {}) }));
  };

  /**
   * Sonarr's search only knows a show's English title on TVDB ("Checkout"), not the name people use
   * ("Kupa Rashit", "קופה ראשית"). TMDB matches original and translated names; map its hits to TVDB.
   */
  const tvByOtherNames = async (q: string): Promise<ArrItem[]> => {
    const key = secrets?.get().tmdbApiKey;
    if (!key) return [];
    const { TmdbClient } = await import('../discovery/tmdb.ts');
    const tmdb = new TmdbClient(key);
    const hits = [...(await tmdb.searchTv(q, 'en-US')), ...(await tmdb.searchTv(q, 'he-IL'))];
    const ids = [...new Set(hits.map((h) => h.id))].slice(0, 5);
    const out: ArrItem[] = [];
    for (const id of ids) {
      const ext = await tmdb.tvExternalIds(id).catch(() => null);
      if (!ext?.tvdb_id) continue;
      const [show] = await stack.engines().sonarr.get<ArrItem[]>(`/series/lookup?term=tvdb:${ext.tvdb_id}`).catch(() => []);
      if (show) out.push(show);
    }
    return out;
  };

  /** A library read for a search answers within this, or is taken as not known (never as "no"). */
  const searchReadMs = opts.searchReadMs ?? 5_000;
  const inTime = async <T,>(read: Promise<T>): Promise<T | null> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), searchReadMs)));
    try {
      return await Promise.race([read, late]);
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * Radarr's search goes through its own metadata server, which sometimes finds nothing or does not answer,
   * and does not match Hebrew names. TMDB's hits are shown straight from TMDB (adding one needs only its
   * TMDB id); one already in the library is shown as it is there. When the library cannot say whether it
   * has a hit (its check failed or was late), the hit is marked `libraryUnknown`: its card offers nothing.
   */
  const moviesByTmdb = async (q: string, skip: Set<unknown>): Promise<ArrItem[]> => {
    const key = secrets?.get().tmdbApiKey;
    if (!key) return [];
    const { TmdbClient } = await import('../discovery/tmdb.ts');
    const tmdb = new TmdbClient(key);
    const lists = await Promise.all(['en-US', 'he-IL'].map((l) => tmdb.searchMovie(q, l).catch(() => [])));
    const byId = new Map<number, (typeof lists)[number][number]>();
    for (const h of lists[0]) byId.set(h.id, h);
    for (const h of lists[1]) if (!byId.has(h.id)) byId.set(h.id, h);
    const hits = [...byId.values()].filter((h) => !skip.has(h.id)).slice(0, 10);
    const img = (p?: string | null, size = 'w500') => (p ? `https://image.tmdb.org/t/p/${size}${p}` : null);
    return Promise.all(
      hits.map(async (h) => {
        const check = await inTime(stack.engines().radarr.get<ArrItem[]>(`/movie?tmdbId=${h.id}`, searchReadMs)).catch(() => null);
        if (check?.[0]) return check[0];
        const images = [
          ...(img(h.poster_path) ? [{ coverType: 'poster', remoteUrl: img(h.poster_path)! }] : []),
          ...(img(h.backdrop_path, 'w1280') ? [{ coverType: 'fanart', remoteUrl: img(h.backdrop_path, 'w1280')! }] : []),
        ];
        return { title: h.title, originalTitle: h.original_title, tmdbId: h.id, year: h.release_date ? Number(h.release_date.slice(0, 4)) : undefined, overview: h.overview ?? '', images, ...(check ? {} : { libraryUnknown: true }) } as unknown as ArrItem;
      }),
    );
  };

  /**
   * The engines' search answers a title already in the library with its id but not with what is on disk:
   * Radarr's lookup leaves out `hasFile`, Sonarr's gives every result zeroed statistics. So such a title is
   * read from the library itself, with a short limit. The answer: the library's record; 'gone' (the engine
   * says it is no longer there, 404); or null (failed or late: not known, and never read as "no file").
   */
  const fromLibrary = async (kind: Kind, id: number): Promise<ArrItem | 'gone' | null> => {
    const e = stack.engines();
    const read = (kind === 'tv' ? e.sonarr.get<ArrItem>(`/series/${id}`, searchReadMs) : e.radarr.get<ArrItem>(`/movie/${id}`, searchReadMs)).then(
      (x) => (x && x.id === id ? x : null),
      (err) => (err instanceof HttpError && err.status === 404 ? ('gone' as const) : null),
    );
    return inTime(read);
  };
  /** A search result as a card: what is on disk always from the library's own record, never from the search answer. */
  const searchCard = (kind: Kind, r: ArrItem, lib: ArrItem | 'gone' | null | undefined, queue: Map<number, QueueRecord[]>): LibraryItem => {
    // Found only through TMDB, and the library could not say whether it has it: nothing is offered on a guess.
    if (!r.id) return toItem(kind, r, queue, r.libraryUnknown === true);
    // Removed from the library since the search: offered as a title that is not there.
    if (lib === 'gone') return toItem(kind, { ...r, id: undefined }, queue);
    if (!lib) return toItem(kind, r, queue, true);
    return toItem(kind, { ...r, ...lib, tmdbId: lib.tmdbId || r.tmdbId }, queue);
  };

  app.get<{ Querystring: { kind: Kind; q: string } }>('/api/search', async (req) => {
    const { kind, q } = req.query;
    if (!q?.trim()) return [];
    const e = stack.engines();
    const term = encodeURIComponent(q.trim());
    const [results, queue, extra] = await Promise.all([
      // The engine's own search (its metadata server): skipped while that server does not answer.
      metadataDown(kind === 'tv' ? 'sonarr' : 'radarr')
        ? Promise.resolve([] as ArrItem[])
        : (kind === 'tv' ? e.sonarr.get<ArrItem[]>(`/series/lookup?term=${term}`, 20_000) : e.radarr.get<ArrItem[]>(`/movie/lookup?term=${term}`, 20_000)).catch((err) => {
            if (!(err instanceof HttpError && err.status < 500)) markMetadataDown(kind === 'tv' ? 'sonarr' : 'radarr');
            return [] as ArrItem[];
          }),
      queueBy(kind),
      kind === 'tv' ? tvByOtherNames(q.trim()).catch(() => [] as ArrItem[]) : Promise.resolve([] as ArrItem[]),
    ]);
    // Shows known by another name (Hebrew/original title): found through TMDB, added after Sonarr's own hits.
    const seen = new Set(results.map((r) => r.tvdbId));
    for (const x of extra) if (!seen.has(x.tvdbId)) results.unshift(x), seen.add(x.tvdbId);
    if (kind === 'movie') {
      const have = new Set(results.map((r) => r.tmdbId));
      for (const x of await moviesByTmdb(q.trim(), have).catch(() => [] as ArrItem[])) if (!have.has(x.tmdbId)) results.push(x), have.add(x.tmdbId);
    }
    // The title typed first, then the rest (Sonarr/Radarr's own order is fuzzy).
    const ranked = rankByTitle(results, q.trim(), (r) => [
      r.title as string | undefined,
      ...(((r as { alternateTitles?: { title?: string }[] }).alternateTitles ?? []).map((a) => a.title)),
      (r as { originalTitle?: string }).originalTitle,
    ]);
    const top = ranked.slice(0, 30);
    // Shows TVDB knows but without a TMDB id in Sonarr's answer: look it up, so the card can open a preview.
    const key = secrets?.get().tmdbApiKey;
    const tmdbIds = async () => {
      if (kind !== 'tv' || !key) return;
      const { TmdbClient } = await import('../discovery/tmdb.ts');
      const tmdb = new TmdbClient(key);
      await Promise.all(
        top.map(async (r) => {
          if (r.tmdbId || !r.tvdbId) return;
          const id = await tmdb.tvByTvdb(r.tvdbId as number).catch(() => null);
          if (id) r.tmdbId = id;
        }),
      );
    };
    // Every title in the library read from it at the same time (and next to the TMDB ids).
    const [libs] = await Promise.all([Promise.all(top.map((r) => (r.id ? fromLibrary(kind, r.id) : undefined))), tmdbIds()]);
    return withHebrew(
      kind,
      top.map((r, i) => {
        const item = searchCard(kind, r, libs[i], queue);
        return { item, tmdbId: item.tmdbId ?? (r.tmdbId as number | undefined) };
      }),
    );
  });

  /**
   * The last whole list each engine gave: shown, and said to be from before, while the engine is SILENT (only then:
   * an engine stopped on purpose or answering an error of its own keeps its own answer and words). `late`: it came
   * after its request had given up, and no request has shown it yet — the next one shows it as the list it is.
   */
  const lastList = new Map<Kind, { items: ArrItem[]; late: boolean }>();
  app.get<{ Params: { kind: Kind } }>('/api/library/:kind', async (req, reply) => {
    const kind = req.params.kind;
    // The last whole list is given at once while the next is asked for (engines/kept.ts); a list with a part not
    // known is the page's answer only when there is no whole one to show.
    const s = await kept.serve<LibraryListKept>('GET /api/library/:kind', kind, async () => {
      const e = stack.engines();
      const q = ask.request();
      const keep = (late: boolean) => (list: ArrItem[]) => (Array.isArray(list) && lastList.set(kind, { items: list, late }), list);
      // The whole list gets 8 s of the page, and may itself take 20: its answer is kept when it comes, for the next request.
      const read = q
        .quick(engineOf(kind), (ms) => (kind === 'tv' ? e.sonarr.get<ArrItem[]>('/series', Math.max(ms, 20_000)) : e.radarr.get<ArrItem[]>('/movie', Math.max(ms, 20_000))), { limitMs: LIST_MS, late: keep(true) })
        .then(keep(false));
      const [fresh, queue, downloads] = await Promise.all([read.catch((err) => (err instanceof EngineSilent && lastList.has(kind) ? null : Promise.reject(err))), pageQueue(kind, q), downloadsAnswer(q)]);
      const kept = lastList.get(kind)!;
      const items = fresh ?? kept.items;
      // The list that came late is the engine's answer to the look before this one: shown once as it is, not as old.
      const fromBefore = !fresh && !kept.late;
      if (!fresh) kept.late = false;
      // What this answer could not find out (said in a header below).
      const notKnown = [...(fromBefore ? ['library'] : []), ...(queue && downloads ? [] : ['downloads'])];
      const order: Record<ItemStatus, number> = { downloading: 0, wanted: 1, partial: 2, downloaded: 3, not_in_library: 4, unknown: 5 };
      const languageOf = libraryLanguages(db, kind, (m) => app.log.warn(m));
      const list = await withHebrew(kind, items.map((i) => ({ item: { ...toItem(kind, i, queue ?? new Map()), originalLanguage: languageOf(i) }, tmdbId: i.tmdbId as number | undefined })));
      const noSubs = missingHebrewSubs(kind);
      for (const it of list) if (it.id != null && noSubs.has(it.id) && it.downloaded) (it as LibraryItem & { noHebrewSubs?: boolean }).noHebrewSubs = true;
      return { list: list.sort((a, b) => order[a.status] - order[b.status] || a.title.localeCompare(b.title)), notKnown };
    }, (v) => (v.notKnown.length ? 'silent' : 'whole'));
    // What this answer could not find out, for the screen's one quiet line: the list itself is the last one seen,
    // or the downloads' part (percent, state) is not known. In a header: the answer stays the plain list.
    if (s.value.notKnown.length) reply.header('x-cineharbor-not-known', s.value.notKnown.join(','));
    return marked(reply, { value: s.value.list, stale: s.stale });
  });

  /**
   * Movies / shows (by Radarr/Sonarr id) with a downloaded file that still has no Hebrew subtitles, per Bazarr.
   * Kept 10 minutes. The list never waits for it (Bazarr takes its time over this one, and a minute when it is
   * silent): what is kept is given at once, and it is asked again in the background, one question at a time.
   */
  const subsCache = new Map<Kind, { at: number; ids: Set<number> }>();
  const subsAsking = new Set<Kind>();
  const missingHebrewSubs = (kind: Kind): Set<number> => {
    const c = subsCache.get(kind);
    if ((!c || Date.now() - c.at >= 10 * 60_000) && !subsAsking.has(kind)) {
      subsAsking.add(kind);
      void readMissingSubs(kind)
        .catch(() => {})
        .finally(() => subsAsking.delete(kind));
    }
    return c?.ids ?? new Set();
  };
  const readMissingSubs = async (kind: Kind) => {
    type Row = { radarrId?: number; sonarrSeriesId?: number; missing_subtitles?: { code2?: string; code3?: string }[] };
    const res = await stack
      .bazarr()
      .get<{ data: Row[] }>(kind === 'movie' ? '/movies/wanted?start=0&length=-1' : '/episodes/wanted?start=0&length=-1', 60_000)
      .catch(() => null);
    // No answer: what was kept stays (never "none are missing").
    if (!res) return;
    // The whole list, handed to the shadow line of subtitles (engines/subline.ts): it is not asked for again there.
    if (Array.isArray(res.data)) opts.wantedRead?.(kind, res.data);
    const ids = new Set(
      res.data
        .filter((r) => r.missing_subtitles?.some((m) => m.code2 === 'he' || m.code3 === 'heb'))
        .map((r) => (kind === 'movie' ? r.radarrId : r.sonarrSeriesId))
        .filter((x): x is number => typeof x === 'number'),
    );
    subsCache.set(kind, { at: Date.now(), ids });
  };

  // Everything the user asks for by hand goes to the top of the download queue.
  app.post<{ Body: { tmdbId: number } }>('/api/library/movie', async (req) => {
    const m = await addMovie(stack.engines(), req.body.tmdbId, 'owner');
    priority.request('movie', [m.id]);
    return toItem('movie', m);
  });

  app.post<{ Body: { tvdbId: number; monitor: TvMonitor } }>('/api/library/tv', async (req) => {
    // Followed whole: packs first (engines/packsfirst.ts), so the engine's own search on adding is not asked; the
    // "Download all missing" job does it, once the engine knows the show's episodes (`fresh`).
    const whole = req.body.monitor === 'all' && !!opts.bringSearch;
    const s = await addShow(stack.engines(), req.body.tvdbId, req.body.monitor, 'owner', { search: !whole });
    priority.request('series', [s.id]);
    if (whole && typeof s.id === 'number') opts.bringSearch!(s.id, null, { fresh: true });
    return toItem('tv', s);
  });

  // ---------- Detail pages ----------

  /** A title removed from the engine: a plain 404 'not_found', so the page can say so instead of loading forever. */
  const goneAs404 = (err: unknown): never => {
    if (err instanceof HttpError && err.status === 404) throw Object.assign(new Error('not_found'), { statusCode: 404 });
    throw err;
  };
  /**
   * A title's page from memory (engines/kept.ts): its downloads' part is from before, so the page offers nothing that
   * starts a download meanwhile (`notKnown: ['downloads']`, the rule of a page whose downloads are not known): a film
   * downloading since would be drawn "not downloaded" with "Search now".
   */
  const titleServed = <T extends { notKnown?: string[] }>(reply: FastifyReply, s: Served<T>): T =>
    marked(reply, s.stale ? { ...s, value: { ...s.value, notKnown: [...new Set([...(s.value.notKnown ?? []), 'downloads'])] } } : s);
  const titleJudge = (v: { notKnown?: string[] }): Judged => (v.notKnown?.length ? 'silent' : 'whole');
  app.get<{ Params: { id: string } }>('/api/movie/:id', async (req, reply) => {
    const id = req.params.id;
    const s = await kept.serve('GET /api/movie/:id', String(Number(id)), async () => {
      const { radarr } = stack.engines();
      const page = ask.request();
      const [m, known, downloads] = await Promise.all([page.quick('films', (ms) => radarr.get<ArrItem>(`/movie/${id}`, ms)).catch(goneAs404), pageQueue('movie', page), downloadsAnswer(page)]);
      const queue = known ?? new Map<number, QueueRecord[]>();
      const extra = await tmdbExtra('movie', m.tmdbId);
      const q = queue.get(m.id!) ?? [];
      return {
        ...toItem('movie', m, queue),
        ...extra,
        // The downloads' part of this page is not known right now (the page says so in one line).
        ...(known && downloads ? {} : { notKnown: ['downloads'] }),
        backdrop: extra?.backdrop ?? image(m, 'fanart'),
        // Where it was made, its language, who made it; what Radarr knows when TMDB did not answer.
        facts: extra?.facts ?? engineFacts('movie', m),
        runtime: m.runtime ?? null,
        certification: m.certification ?? null,
        file: m.movieFile
          ? {
              name: m.movieFile.relativePath,
              size: m.movieFile.size,
              quality: m.movieFile.quality.quality.name,
              hdr: m.movieFile.mediaInfo?.videoDynamicRangeType || null,
              video: m.movieFile.mediaInfo?.videoCodec ?? null,
              audio: m.movieFile.mediaInfo ? `${m.movieFile.mediaInfo.audioCodec ?? ''} ${m.movieFile.mediaInfo.audioChannels ?? ''}`.trim() : null,
              embeddedSubtitles: m.movieFile.mediaInfo?.subtitles || null,
              added: m.movieFile.dateAdded,
            }
          : null,
        queue: q.map((r) => ({ id: r.id, release: r.title, quality: r.quality?.quality.name ?? null, progress: progressOf(r), size: r.size, status: r.trackedDownloadState ?? r.status, timeleft: r.timeleft ?? null })),
      } as ReturnType<typeof toItem> & Record<string, unknown> & { notKnown?: string[] };
    }, titleJudge);
    return titleServed(reply, s);
  });

  app.get<{ Params: { id: string } }>('/api/show/:id', async (req, reply) => {
    const id = req.params.id;
    const s = await kept.serve('GET /api/show/:id', String(Number(id)), async () => {
      const { sonarr } = stack.engines();
      type Episode = { id: number; seasonNumber: number; episodeNumber: number; title: string; airDateUtc?: string; overview?: string; hasFile: boolean; monitored: boolean; episodeFileId: number };
      type EpisodeFile = { id: number; size: number; quality: Quality; mediaInfo?: MediaInfo; relativePath: string };
      const page = ask.request();
      const [s, episodes, files, known, downloads] = await Promise.all([
        page.quick('shows', (ms) => sonarr.get<ArrItem>(`/series/${id}`, ms)).catch(goneAs404),
        page.quick('shows', (ms) => sonarr.get<Episode[]>(`/episode?seriesId=${id}`, ms)),
        page.quick('shows', (ms) => sonarr.get<EpisodeFile[]>(`/episodefile?seriesId=${id}`, ms)),
        page.known('shows', (ms) => sonarr.get<{ records: QueueRecord[] }>(`/queue?pageSize=500&seriesIds=${id}`, ms)),
        downloadsAnswer(page),
      ]);
      const queue = known ?? { records: [] as QueueRecord[] };
      const extra = await tmdbExtra('tv', s.tmdbId as number | undefined);
      const fileById = new Map(files.map((f) => [f.id, f]));
      // A pack taken for some episodes only: the season's other episodes are not downloading.
      const { partialSelection, reallyWanted } = await import('../engines/partialpack.ts');
      const partial = opts.state ? partialSelection(opts.state) : new Map<string, Set<number>>();
      const queueByEpisode = new Map(
        queue.records
          .filter((r) => reallyWanted(partial, r))
          .map((r) => [r.episodeId, r]),
      );
      const now = Date.now();
      const seasons = (s.seasons ?? [])
        .filter((x) => x.seasonNumber > 0)
        .map((season) => ({
          number: season.seasonNumber,
          monitored: season.monitored,
          have: season.statistics?.episodeFileCount ?? 0,
          total: season.statistics?.totalEpisodeCount ?? 0,
          // Every episode that has aired (Sonarr's own count leaves out unfollowed ones).
          aired: episodes.filter((e) => e.seasonNumber === season.seasonNumber && !!e.airDateUtc && Date.parse(e.airDateUtc) <= now).length,
          sizeOnDisk: season.statistics?.sizeOnDisk ?? 0,
          episodes: episodes
            .filter((e) => e.seasonNumber === season.seasonNumber)
            .sort((a, b) => a.episodeNumber - b.episodeNumber)
            .map((e) => {
              const f = e.episodeFileId ? fileById.get(e.episodeFileId) : undefined;
              const q = queueByEpisode.get(e.id);
              const aired = !!e.airDateUtc && Date.parse(e.airDateUtc) <= now;
              return {
                id: e.id,
                number: e.episodeNumber,
                // Its file (null: none known). "Stop and remove" says how many episodes one file holds (a double episode).
                fileId: e.episodeFileId || null,
                title: e.title,
                airDate: e.airDateUtc ?? null,
                overview: e.overview ?? '',
                monitored: e.monitored,
                status: f ? 'downloaded' : q ? 'downloading' : !aired ? 'upcoming' : e.monitored ? 'wanted' : 'skipped',
                quality: f?.quality.quality.name ?? null,
                hdr: f?.mediaInfo?.videoDynamicRangeType || null,
                size: f?.size ?? null,
                progress: q ? progressOf(q) : null,
                // Its download (to move it up, replace it or cancel it from the show's page).
                queueId: q?.id ?? null,
                hash: q?.downloadId ?? null,
                // Which release is downloading, from where, and how it is going.
                download: q
                  ? {
                      release: q.title,
                      indexer: q.indexer ?? null,
                      quality: q.quality?.quality.name ?? null,
                      timeleft: q.timeleft ?? null,
                      problem: q.errorMessage || summarizeMessages(q.statusMessages?.flatMap((m) => m.messages) ?? []),
                    }
                  : null,
              };
            }),
        }))
        .sort((a, b) => b.number - a.number);
      return {
        ...toItem('tv', s, new Map(queue.records.length ? [[s.id!, queue.records]] : [])),
        ...extra,
        backdrop: extra?.backdrop ?? image(s, 'fanart'),
        facts: extra?.facts ?? engineFacts('tv', s),
        seriesStatus: s.status ?? null,
        dvd: (await page.known('shows', () => seriesDvd(sonarr, (s as { qualityProfileId?: number }).qualityProfileId))) ?? false,
        seasons,
        // The specials (season 0), which the page does not show as a season: "stop and remove" finds one that plays.
        specials: episodes
          .filter((e) => e.seasonNumber === 0)
          .sort((a, b) => a.episodeNumber - b.episodeNumber)
          .map((e) => ({ id: e.id, number: e.episodeNumber, fileId: e.episodeFileId || null })),
        ...(known && downloads ? {} : { notKnown: ['downloads'] }),
      } as ReturnType<typeof toItem> & Record<string, unknown> & { notKnown?: string[] };
    }, titleJudge);
    return titleServed(reply, s);
  });

  /** Allow DVD/SD quality for one show (never made in HD), or back to HD only. */
  app.post<{ Params: { id: string }; Body: { on: boolean } }>('/api/show/:id/dvd', async (req) => {
    await setSeriesDvd(stack.engines(), Number(req.params.id), !!req.body?.on);
    return { ok: true };
  });

  // ---------- Actions ----------

  /** Search indexers for all available releases (slow: queries every indexer). */
  app.get<{ Querystring: { movieId?: string; episodeId?: string } }>('/api/releases', async (req) => {
    const e = stack.engines();
    type Release = { guid: string; indexerId: number; indexer: string; title: string; size: number; seeders?: number; leechers?: number; quality: Quality; customFormatScore: number; rejected: boolean; rejections: string[]; ageHours?: number; languages?: { name: string }[] };
    const list = req.query.movieId
      ? await e.radarr.get<Release[]>(`/release?movieId=${req.query.movieId}`, 180_000)
      : await e.sonarr.get<Release[]>(`/release?episodeId=${req.query.episodeId}`, 180_000);
    return list
      .map((r) => ({ guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, title: r.title, size: r.size, seeders: r.seeders ?? null, quality: r.quality.quality.name, score: r.customFormatScore, rejected: r.rejected, rejections: r.rejections, ageHours: r.ageHours ?? null }))
      .sort((a, b) => Number(a.rejected) - Number(b.rejected) || b.score - a.score || (b.seeders ?? 0) - (a.seeders ?? 0));
  });

  /** The whole-season packs of a season (slow: queries every indexer). */
  app.get<{ Querystring: { seriesId: string; season: string } }>('/api/releases/season', async (req) => {
    const e = stack.engines();
    type Release = { guid: string; indexerId: number; indexer: string; title: string; size: number; seeders?: number; quality: Quality; customFormatScore: number; rejected: boolean; rejections: string[]; ageHours?: number; fullSeason?: boolean; protocol?: string; downloadUrl?: string; magnetUrl?: string };
    const list = await e.sonarr.get<Release[]>(`/release?seriesId=${Number(req.query.seriesId)}&seasonNumber=${Number(req.query.season)}`, 180_000);
    const { packSeasons } = await import('../engines/seriespacks.ts');
    return list
      .filter((r) => r.fullSeason && (!r.protocol || r.protocol === 'torrent'))
      .map((r) => {
        // A pack of several seasons (Dec 5): the engine would import one season of it and may delete the rest, so it is
        // offered the whole-show way (engines/seriespacks.ts), never the engine's grab. The engine's objections that are
        // only about its own handling (several seasons, its size limit, "wrong season") do not apply to that way.
        const multi = packSeasons(r.title);
        const rejections = multi ? r.rejections.filter((x) => !/multi-?season|maximum allowed|wrong season|full season/i.test(x)) : r.rejections;
        return { guid: r.guid, indexerId: r.indexerId, indexer: r.indexer, title: r.title, size: r.size, seeders: r.seeders ?? null, quality: r.quality.quality.name, score: r.customFormatScore, rejected: multi ? rejections.length > 0 : r.rejected, rejections, ageHours: r.ageHours ?? null, multi, ...(multi ? { downloadUrl: r.downloadUrl, magnetUrl: r.magnetUrl } : {}) };
      })
      .sort((a, b) => b.score - a.score || (b.seeders ?? 0) - (a.seeders ?? 0));
  });

  /** Packs of the whole show (several seasons), from the public sites (see seriespacks.ts). */
  app.get<{ Querystring: { seriesId: string } }>('/api/series-packs', async (req) => {
    const e = stack.engines();
    const id = Number(req.query.seriesId);
    const s = await e.sonarr.get<{ title: string; year?: number }>(`/series/${id}`);
    const { searchSeriesPacks, firstMissingSeason } = await import('../engines/seriespacks.ts');
    // The shows engine's own season search, for the show's first season with an episode missing, finds packs the text
    // search does not (Dec 5); within a page's limit (a request away from home is cut at 100 s).
    const eps = await e.sonarr.get<{ seasonNumber: number; hasFile?: boolean; airDateUtc?: string }[]>(`/episode?seriesId=${id}`, 20_000).catch(() => null);
    return searchSeriesPacks(stack, s.title, { year: s.year, seriesId: id, season: firstMissingSeason(eps ?? []), engineMs: 75_000 });
  });

  /** Take a whole-show pack: the missing episodes, one season, or everything. */
  app.post<{ Body: { seriesId: number; release: import('../engines/seriespacks.ts').PackResult; mode: import('../engines/seriespacks.ts').Mode } }>('/api/series-packs/take', async (req, reply) => {
    if (!opts.state) return reply.code(500).send({ error: 'no_state' });
    const e = stack.engines();
    const b = req.body;
    const s = await e.sonarr.get<{ title: string }>(`/series/${Number(b.seriesId)}`);
    const { takeSeriesPack, privateSite } = await import('../engines/seriespacks.ts');
    // This way follows a public pack (imported, then deleted). A private site's pack must seed whole: refused, also when
    // the sites' list cannot be read (rule 5). A release from the season packs panel names its site as the engine does.
    if ((await privateSite(stack, b.release?.indexer, b.release?.indexerId).catch(() => true)) !== false) return reply.code(409).send({ error: 'private_site' });
    try {
      await takeSeriesPack(stack, opts.state, b.release, Number(b.seriesId), s.title, b.mode);
      return { ok: true };
    } catch (err) {
      if (err instanceof NoRoomError) {
        app.log.info(`${s.title} pack: not taken, ${err.disk} has too little room (${err.why})`);
        return reply.code(409).send(noRoomBody(err));
      }
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Cancel a whole-show pack: the torrent and its files go, and it is no longer followed. Decided by the torrent,
   * not the job: one that is there is cancelled with or without a job; absent from a list that is not empty it is
   * gone (nothing changes); an empty list or no answer cannot tell (qBittorrent may be loading it) and deletes nothing.
   */
  app.post<{ Body: { hash: string; force?: boolean } }>('/api/series-packs/cancel', async (req, reply) => {
    const h = String(req.body?.hash ?? '');
    const q = stack.engines().qbit;
    type P = { hash: string; name?: string; tracker?: string; progress: number; size?: number; total_size?: number; ratio?: number; seeding_time?: number; downloaded?: number };
    const list = (await q.torrents().catch(() => null)) as unknown as P[] | null;
    if (!list?.length) return reply.code(503).send({ error: 'engines_unavailable' });
    const t = list.find((x) => x.hash.toLowerCase() === h.toLowerCase());
    if (!t) return { ok: true, gone: true };
    // A private site: deleting a pack past the part its site counts (`dropFrom`) before it has seeded breaks the site's rules — make
    // the owner confirm it, as for any the private site download. A pack whose tracker cannot be told counts as one.
    if (!req.body?.force) {
      // Its own bytes count too: a pack switched to take nothing shows 0 % although some of it was downloaded (6 Dec 2026).
      if (t.progress >= dropFrom() || (t.downloaded ?? 0) > 0) {
        const d = duty();
        const memory = d.memory(opts.state);
        const job = (opts.state?.get<{ hash?: string; seed?: boolean }[]>('packs.series') ?? []).find((j) => j.hash?.toLowerCase() === h.toLowerCase());
        const ofSite = job?.seed || (await fromSite(q, t)) !== false;
        // What this route cancels is a whole-show pack, whatever its name: "seeded" by the pack's time. A pack
        // downloaded in part ("only what is missing") is seeded only at ratio 1:1: the site counts no hours for it.
        const { PACKS_CATEGORY } = await import('../engines/seriespacks.ts');
        const o = d.duty({ hash: t.hash, name: t.name ?? '', size: t.size ?? 0, total_size: t.total_size, category: PACKS_CATEGORY, ratio: t.ratio ?? 0, seeding_time: t.seeding_time ?? 0, tracker: t.tracker }, memory);
        const seeded = t.progress >= 1 && !o.untilRatio && o.minutesLeft === 0;
        // The guard's own hours for a pack (180), and once it is finished what is left of them.
        const left = t.progress >= 1 && !o.untilRatio ? { minutesLeft: o.minutesLeft } : {};
        if (ofSite && !seeded) return reply.code(409).send({ error: 'hnr_risk', progress: Math.round(t.progress * 100), hours: Math.round(o.minutes / 60), ...left, ...(d.sizesShown(t) && d.downloadedInPart(t, memory) ? { untilRatio: true } : {}) });
      }
    }
    // Not deleted (qBittorrent restarting): the pack stays followed, so it is still shown and imported.
    if (!(await q.deleteTorrents([h], true).then(() => true, () => false))) return reply.code(502).send({ error: 'engines_unavailable' });
    if (opts.state) opts.state.set('packs.series', (opts.state.get<{ hash?: string }[]>('packs.series') ?? []).filter((j) => j.hash !== h));
    return { ok: true };
  });

  /** Take a season pack: all of it, or only one episode out of it (see partialpack.ts). */
  // One grab per pack at a time (by release name). A second tap, or another episode of the same pack from
  // the other device, waits for the first grab's answer and shares it: counting the pack as taken before
  // Sonarr said yes would answer "ok" for a grab Sonarr then refuses.
  const grabbingPack = new Map<string, Promise<{ ok: true; slow?: true }>>();
  type PJ = import('../engines/partialpack.ts').PartialJob;
  app.post<{ Body: { guid: string; indexerId: number; title: string; seriesId: number; season: number; episode?: { id: number; number: number }; indexer?: string; size?: number } }>('/api/releases/grab-pack', async (req, reply) => {
    const e = stack.engines();
    const b = req.body;
    const state = opts.state;
    // A pack of several seasons is never the shows engine's grab: it imports one season and may delete the rest (Dec 5).
    // The panel offers it the whole-show way (`/api/series-packs/take`).
    if ((await import('../engines/seriespacks.ts')).packSeasons(String(b?.title ?? ''))) return reply.code(409).send({ error: 'multi_season' });
    const { downloadsPaused, pickedByHand } = await import('../engines/pause.ts');
    const pp = await import('../engines/partialpack.ts');
    // A pack whose records are being taken off Sonarr's queue (its jobs are done): one episode of it would follow a
    // pack Sonarr no longer tracks, and asking Sonarr again cannot work, for one episode or the whole season (the
    // torrent is still in qBittorrent, seeding: adding it again is refused). Refused at once, with nothing saved, so
    // the panel says why. No wait comes between this look and `packTaken` with the saving of the job below, so the
    // round cannot mark the pack in between.
    // These two may wait on the engines: asked before the look for the pack's mark, so no wait comes between that look
    // and the saving of the job (below).
    // A pack of the private site: room on its show's disk first (stage (b), engines/roomcheck.ts).
    {
      const room = await roomForGrab(e.sonarr as never, { indexer: b.indexer, indexerId: b.indexerId, size: b.size, seriesId: Number(b.seriesId) }, diskOfContainerPath);
      if (!room.ok) {
        app.log.info(`Season pack: not taken, ${room.disk} has too little room (${room.why}); nothing was taken from the private site`);
        return reply.code(409).send(noRoomBody(room));
      }
    }
    // Moved to another disk in the last 30 minutes: the list he picked from may carry the old disk's tag. Searched
    // again instead (a fresh search carries the new one); he picks again in a few minutes (docs 6.25).
    if (state && movedLately(state, 'tv', Number(b.seriesId))) {
      await e.sonarr.post('/command', { name: 'SeasonSearch', seriesId: Number(b.seriesId), seasonNumber: b.season }).catch(() => {});
      return reply.code(409).send({ error: 'moved_lately' });
    }
    if (state && pp.packLetGo(state, b.title)) return reply.code(409).send({ error: 'pack_let_go' });
    if (b.episode) priority.request('episode', [b.episode.id]);
    else priority.request('series', [b.seriesId]);
    // Picked by hand like a single version: while paused the guard keeps it, stopped, for the resume.
    if (state) pickedByHand(state, b.episode ? 'episode' : 'series', b.episode ? b.episode.id : Number(b.seriesId));
    // Never replaced by itself later (engines/stuck.ts), however long it waits for a source.
    if (state) noteHandPick(state, b.episode ? 'episode' : 'series', b.episode ? b.episode.id : Number(b.seriesId));
    // Read when the answer goes out: the screen then says "starts when downloads resume", not "downloading".
    const paused = () => !!state && downloadsPaused(state);
    if (!b.episode || !state) {
      await e.sonarr.post('/release', { guid: b.guid, indexerId: b.indexerId }, 60_000);
      return { ok: true, paused: paused() };
    }
    const job: PJ = { title: b.title, seriesId: b.seriesId, episodeId: b.episode.id, season: b.season, episode: b.episode.number, at: Date.now() };
    const key = pp.norm(b.title);
    const pending = grabbingPack.get(key);
    // The job of the same episode from another pack is never let go here: it stays stored with a note of this job
    // (`addPartialJob`), and the round lets its pack go once this pack is really there in qBittorrent.
    if (pending) {
      // A refusal (Sonarr's, thrown here too, or the mark looked for below) saves no job of this tap. Its hand-pick
      // record and its priority request were written above, before the wait, as for any grab Sonarr refuses; both
      // lapse after 48 hours.
      const answer = await pending;
      // Read again after the wait: the pack may be marked as being let go since.
      if (pp.packLetGo(state, b.title)) return reply.code(409).send({ error: 'pack_let_go' });
      const jobs = state.get<PJ[]>('packs.partial') ?? [];
      if (!jobs.some((j) => j.episodeId === job.episodeId && pp.norm(j.title) === key)) pp.addPartialJob(state, job);
      return { ...answer, paused: paused() };
    }
    // Another episode out of a pack already taken: the same torrent — only its files change.
    if (pp.packTaken(state, b.title)) {
      pp.addPartialJob(state, job);
      return { ok: true, paused: paused() };
    }
    // The one-episode job is saved before Sonarr is asked: a grab answered late (Sonarr grabs anyway) still
    // finds its job, or the whole season would download.
    pp.addPartialJob(state, job);
    const grab = (async () => {
      try {
        await e.sonarr.post('/release', { guid: b.guid, indexerId: b.indexerId }, 60_000);
        return { ok: true } as const;
      } catch (err) {
        // No answer in time: Sonarr usually grabs anyway. The job stays (given up after 30 minutes if no such
        // torrent appears), and nothing else changes: the round finds out which pack the episode comes from.
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { ok: true, slow: true } as const;
        // Any answer from Sonarr, whatever its text, is a refusal: the job goes, and the job it replaced is the
        // episode's job again.
        pp.undoPartialJob(state, job);
        throw err;
      }
    })();
    grabbingPack.set(key, grab);
    try {
      return { ...(await grab), paused: paused() };
    } finally {
      grabbingPack.delete(key);
    }
  });

  /**
   * Hand grabs on their way, by version: Sonarr/Radarr fetch the .torrent first (seconds, sometimes over a
   * minute). A second tap, or a retry after a timeout, waits for the first instead of grabbing again (for
   * A private site: the same .torrent taken twice). Kept while on its way, and 5 minutes after our own time limit
   * ran out; one that got its answer (done or failed) is forgotten, so picking it again sends it again.
   */
  const grabbing = new Map<string, { at: number; p: Promise<unknown> }>();
  app.post<{ Body: { kind: Kind; guid: string; indexerId: number; movieId?: number; episodeId?: number; indexer?: string; size?: number } }>('/api/releases/grab', async (req, reply) => {
    const e = stack.engines();
    if (req.body.movieId) priority.request('movie', [req.body.movieId]);
    if (req.body.episodeId) priority.request('episode', [req.body.episodeId]);
    // While paused it waits, stopped, for the resume (the pause guard keeps it), and the screen says so.
    const { downloadsPaused, pickedByHand } = await import('../engines/pause.ts');
    const c = req.body.kind === 'movie' ? e.radarr : e.sonarr;
    // Moved to another disk in the last 30 minutes (docs 6.25): searched again instead, he picks again in a few minutes.
    if (opts.state) {
      const st = opts.state;
      const movie = req.body.movieId;
      const series = !movie && req.body.episodeId && anyMovedLately(st, 'tv') ? ((await e.sonarr.get<{ seriesId?: number }>(`/episode/${req.body.episodeId}`).catch(() => null))?.seriesId ?? null) : null;
      if ((movie && movedLately(st, 'movie', movie)) || (series != null && movedLately(st, 'tv', series))) {
        await (movie ? e.radarr.post('/command', { name: 'MoviesSearch', movieIds: [movie] }) : e.sonarr.post('/command', { name: 'EpisodeSearch', episodeIds: [req.body.episodeId] })).catch(() => {});
        return reply.code(409).send({ error: 'moved_lately' });
      }
    }
    // A version of the private site: room on its title's disk first (stage (b), engines/roomcheck.ts); nothing taken else.
    {
      const room = await roomForGrab(c as never, { indexer: req.body.indexer, indexerId: req.body.indexerId, size: req.body.size, movieId: req.body.movieId, episodeId: req.body.episodeId }, diskOfContainerPath);
      if (!room.ok) {
        app.log.info(`Version: not taken, ${room.disk} has too little room (${room.why}); nothing was taken from the private site`);
        return reply.code(409).send(noRoomBody(room));
      }
    }
    // The hand pick is written down only once nothing refused it (a refused grab leaves no 48-hour mark behind).
    if (opts.state) pickedByHand(opts.state, req.body.movieId ? 'movie' : 'episode', req.body.movieId ?? req.body.episodeId);
    if (opts.state) noteHandPick(opts.state, req.body.movieId ? 'movie' : 'episode', req.body.movieId ?? req.body.episodeId);
    const key = `${req.body.kind}:${req.body.guid}`;
    for (const [k, g] of grabbing) if (Date.now() - g.at > 5 * 60_000) grabbing.delete(k);
    let g = grabbing.get(key);
    if (!g) {
      g = { at: Date.now(), p: c.post('/release', { guid: req.body.guid, indexerId: req.body.indexerId }, 60_000) };
      grabbing.set(key, g);
    }
    const paused = !!opts.state && downloadsPaused(opts.state);
    try {
      await g.p;
    } catch (err) {
      // No answer within our own time limit: Sonarr/Radarr usually grab it all the same. Said as "on its way",
      // not as a failure that invites a second grab. Only our own limit counts: an engine that answered with an
      // error (whatever its text says, "timed out" included) did not grab it, and a retry must be sent.
      if (!(err instanceof HttpError) && err instanceof Error && err.name === 'TimeoutError') return reply.code(202).send({ ok: true, pending: true, paused });
      if (grabbing.get(key) === g) grabbing.delete(key);
      throw err;
    }
    // Done: a later pick of the same version (after a cancel on Home) is a new grab.
    if (grabbing.get(key) === g) grabbing.delete(key);
    return { ok: true, paused };
  });

  /** Ask the engine to search now (movie, whole season, or single episodes). */
  app.post<{ Body: { kind: Kind; movieId?: number; seriesId?: number; seasonNumber?: number; episodeIds?: number[] } }>('/api/search-now', async (req, reply) => {
    // While paused the sites' automatic search is off (pause.ts, quietSearches): this search would find nothing.
    if (opts.state && (await import('../engines/pause.ts')).downloadsPaused(opts.state)) return reply.code(409).send({ error: 'downloads_paused' });
    const e = stack.engines();
    const b = req.body;
    // A show's or a season's search (Nov 29): first what a download already in the download program has is brought, then
    // only the rest is searched (engines/bringfrom.ts). That takes minutes: saved, answered at once, done in the background.
    if (b.kind === 'tv' && b.seriesId != null && !b.episodeIds?.length && opts.bringSearch) {
      priority.request('series', [b.seriesId]);
      opts.bringSearch(b.seriesId, b.seasonNumber ?? null);
      return { ok: true, bringing: true };
    }
    if (b.kind === 'movie') priority.request('movie', [b.movieId]);
    else if (b.episodeIds?.length) priority.request('episode', b.episodeIds);
    else priority.request('series', [b.seriesId]);
    if (b.kind === 'movie') await e.radarr.post('/command', { name: 'MoviesSearch', movieIds: [b.movieId] });
    else if (b.episodeIds?.length) {
      await e.sonarr.put('/episode/monitor', { episodeIds: b.episodeIds, monitored: true });
      await e.sonarr.post('/command', { name: 'EpisodeSearch', episodeIds: b.episodeIds });
    } else if (b.seasonNumber != null) {
      // The show must be followed too, or Sonarr skips it ("Not followed").
      const s = await e.sonarr.get<ArrItem & { monitored?: boolean }>(`/series/${b.seriesId}`);
      s.monitored = true;
      s.seasons = s.seasons?.map((x) => (x.seasonNumber === b.seasonNumber ? { ...x, monitored: true } : x));
      await e.sonarr.put(`/series/${b.seriesId}`, s);
      const eps = (await e.sonarr.get<{ id: number; seasonNumber: number }[]>(`/episode?seriesId=${b.seriesId}`)).filter((x) => x.seasonNumber === b.seasonNumber).map((x) => x.id);
      if (eps.length) await e.sonarr.put('/episode/monitor', { episodeIds: eps, monitored: true });
      await e.sonarr.post('/command', { name: 'SeasonSearch', seriesId: b.seriesId, seasonNumber: b.seasonNumber });
    } else {
      // The whole show: follow it and every season (specials stay as they are), then search.
      const s = await e.sonarr.get<ArrItem & { monitored?: boolean }>(`/series/${b.seriesId}`);
      s.monitored = true;
      s.seasons = s.seasons?.map((x) => (x.seasonNumber > 0 ? { ...x, monitored: true } : x));
      await e.sonarr.put(`/series/${b.seriesId}`, s);
      const eps = (await e.sonarr.get<{ id: number; seasonNumber: number }[]>(`/episode?seriesId=${b.seriesId}`)).filter((x) => x.seasonNumber > 0).map((x) => x.id);
      if (eps.length) await e.sonarr.put('/episode/monitor', { episodeIds: eps, monitored: true });
      await e.sonarr.post('/command', { name: 'SeriesSearch', seriesId: b.seriesId });
    }
    return { ok: true };
  });

  /**
   * "Stop looking for this episode" / "Look for it again" (engines/follow.ts): the episode's own flag in the shows
   * engine, nothing else. Answers within the engine's limit; the same change sent twice is harmless.
   */
  app.post<{ Body: { episodeIds?: unknown; followed?: unknown } }>('/api/episodes/follow', async (req, reply) => {
    const { episodeIds, followed } = req.body ?? {};
    if (!Array.isArray(episodeIds) || !episodeIds.length || !episodeIds.every((n) => Number.isInteger(n) && n > 0) || typeof followed !== 'boolean') return reply.code(400).send({ error: 'bad_request' });
    const { setFollowed } = await import('../engines/follow.ts');
    const a = await setFollowed(stack.engines().sonarr, episodeIds as number[], followed, (m) => app.log.info(m));
    if (!a.ok) return reply.code(503).send({ error: a.why });
    // His choice from now on: a "Download all missing" job no longer follows or searches these by itself (bringfrom.ts).
    if (opts.state) (await import('../engines/bringfrom.ts')).noteOwnerFollow(opts.state as never, episodeIds as number[]);
    return a;
  });

  // ---------- Queue ----------

  /**
   * Everything currently downloading, in qBittorrent queue order. All of it (catching up on an old show
   * can mean hundreds), asked from the engines at most every 4 s however many pages are open.
   */
  // `failed`: the engine did not answer (an empty list then means "unknown", not "nothing downloading").
  /** The two queues for Home's list (asked every 5 seconds): within a page's limit, `failed` when the engine is silent. */
  type Queue = { records: QueueRecord[]; failed?: boolean };
  let pageQueueCache: { at: number; p: Promise<[Queue, Queue]> } | null = null;
  const pageQueues = (q: PageAsk) => {
    if (pageQueueCache && Date.now() - pageQueueCache.at < 4000) return pageQueueCache.p;
    const e = stack.engines();
    const failed = (): Queue => ({ records: [], failed: true });
    const p = Promise.all([
      q.quick('films', (ms) => e.radarr.get<Queue>('/queue?pageSize=2000&includeMovie=true', ms)).catch(failed),
      q.quick('shows', (ms) => e.sonarr.get<Queue>('/queue?pageSize=2000&includeSeries=true&includeEpisode=true', ms)).catch(failed),
    ]);
    pageQueueCache = { at: Date.now(), p };
    return p;
  };
  /** One row of qBittorrent's list, as far as the list's answer reads it. */
  type Row = { hash: string; name?: string; category?: string; tracker?: string; state: string; progress: number; dlspeed: number; num_seeds: number; num_complete?: number; priority: number; size?: number; total_size?: number; eta?: number; ratio?: number; seeding_time?: number; time_active?: number; last_activity?: number; added_on?: number; downloaded?: number; uploaded?: number };
  type PackJob = import('../engines/seriespacks.ts').SeriesPackJob;
  type PackFacts = import('../engines/verdict.ts').PackFacts;
  type QueueFacts = import('../engines/verdict.ts').QueueFacts;
  type Verdict = import('../engines/verdict.ts').Verdict;

  /**
   * A private site's or not, from what is known at once: the record's site, the row's tracker text, what `fromSite`
   * already found out (sites/index.ts). Null otherwise: the list is asked every 5 seconds and never waits on a tracker list.
   */
  const siteNow = async (indexer: string | undefined, hash: string | undefined, t: Row | undefined): Promise<boolean | null> => {
    if (siteIndexer(indexer ?? '')) return true;
    if (t?.tracker) return siteTracker(t.tracker);
    return (hash ? rememberedSite(hash) : undefined) ?? null;
  };

  /**
   * Whole-show packs CineHarbor fetches itself (not in Sonarr's queue): shown with the downloads too. From
   * qBittorrent's list when it was read (`rows`); else one per stored job, from the job alone (a pack must not
   * vanish from Home, with what it needs, each time qBittorrent is slow).
   */
  // A whole-show pack is not in the shows engine's queue, so its row comes with no show and no poster (6 Dec 2026: the
  // owner's Home had none). The show's poster: from the last library list, else read once in the background and kept.
  const packPosters = new Map<number, string | null>();
  const packPoster = (seriesId: number | null | undefined): string | null => {
    if (seriesId == null) return null;
    const listed = lastList.get('tv')?.items.find((x) => x.id === seriesId);
    if (listed) return image(listed, 'poster');
    if (packPosters.has(seriesId)) return packPosters.get(seriesId) ?? null;
    packPosters.set(seriesId, null);
    void stack
      .engines()
      .sonarr.get<ArrItem>(`/series/${seriesId}`, 10_000)
      .then((s) => packPosters.set(seriesId, image(s, 'poster')))
      // Not answered: asked again at a later answer (rule 6: silence tells nothing).
      .catch(() => packPosters.delete(seriesId));
    return null;
  };
  // A pack no job follows and no record names (switched off before `packs.none` was written, or taken in qBittorrent's own
  // page into the category): its show by its release's name (`showOfRelease`), from the last library list, else from the
  // shows engine's list read once in the background and kept (the answer never waits for it; not answered: asked again).
  let packShowList: ArrItem[] | null = null;
  let packShowAsk = false;
  const showsForPacks = (): ArrItem[] | null => {
    const listed = lastList.get('tv')?.items;
    if (listed?.length) return listed;
    if (packShowList || packShowAsk) return packShowList;
    packShowAsk = true;
    void stack
      .engines()
      .sonarr.get<ArrItem[]>('/series', 20_000)
      .then((l) => void (Array.isArray(l) && (packShowList = l)))
      .catch(() => {})
      .finally(() => void (packShowAsk = false));
    return null;
  };
  const seriesPackItems = async (rows: Row[] | null, judge: (f: Omit<PackFacts, 'source' | 'memory'>) => Verdict) => {
    if (!opts.state) return [];
    const { PACKS_CATEGORY } = await import('../engines/seriespacks.ts');
    const { packPhase } = await import('../engines/verdict.ts');
    const jobs = opts.state.get<PackJob[]>('packs.series') ?? [];
    const what = (j?: PackJob) => (!j ? 'all' : j.mode.kind === 'season' ? `season:${j.mode.season}` : j.mode.kind);
    // The seasons the torrent holds, by its release's name (`packCovers`), so the card says "Season 2 pack" and two packs of
    // one show are told apart (Dec 10: two season packs both read "Whole-show pack · Only what is missing"). A whole-show
    // pack, or a name that tells no season: none sent, and the card says what it said before.
    const { packCovers } = await import('../engines/seriespacks.ts');
    const seasonsOf = (name: string | undefined) => {
      const c = name ? packCovers(name) : null;
      return Array.isArray(c) && c.length ? { packSeasons: c } : {};
    };
    // The pack's own bring from the download (engines/bringfrom.ts, its records by the pack's hash): on its way, or ended.
    const brings = opts.state.get<{ pack?: string; phase: string; at: number }[]>('bring.searches') ?? [];
    const bringOf = (hash?: string | null): 'on' | 'done' | undefined => {
      const b = hash ? brings.filter((x) => x.pack === hash.toLowerCase()).sort((x, y) => y.at - x.at)[0] : undefined;
      return !b ? undefined : b.phase === 'done' ? 'done' : 'on';
    };
    const common = { queueId: -1, kind: 'tv' as Kind, source: 'pack' as const, episodeId: null, subtitle: null, poster: null as string | null, quality: null, status: 'downloading', error: null, searchable: false, grabbed: false };
    if (!rows) {
      return Promise.all(
        jobs.map(async (j) => {
          const trackers = await siteNow(undefined, j.hash, undefined);
          return {
          ...common,
          id: `pack-${j.hash ?? `job-${j.at}`}`,
          libraryId: j.seriesId,
          poster: packPoster(j.seriesId),
          hash: j.hash ?? null,
          title: j.show,
          seriesPack: what(j),
          ...seasonsOf(j.title),
          release: j.title,
          // Not known while the list is not read.
          progress: null,
          size: null,
          timeleft: null,
          speed: null,
          seeds: null,
          position: null,
          privateSite: j.seed ? true : trackers,
          phase: packPhase(j),
          verdict: judge({ job: j, listRead: false, trackers, bring: bringOf(j.hash) }),
          };
        }),
      );
    }
    const jobOf = (t: Row) => jobs.find((x) => x.hash?.toLowerCase() === t.hash.toLowerCase());
    // A private site's pack switched to take nothing has no job any more: its own record names the show it was taken for.
    const { NONE_KEY } = await import('../engines/seriespacks.ts');
    const nones = opts.state.get<import('../engines/seriespacks.ts').NoneRecord[]>(NONE_KEY) ?? [];
    const noneOf = (t: Row) => nones.find((x) => x.hash.toLowerCase() === t.hash.toLowerCase());
    const out = [];
    for (const t of rows.filter((x) => x.category === PACKS_CATEGORY)) {
      const j = jobOf(t);
      const none = j ? undefined : noneOf(t);
      const named = j || none ? null : (await import('../engines/seriespacks.ts')).showOfRelease(t.name ?? '', showsForPacks() ?? []);
      const seriesId = j?.seriesId ?? none?.seriesId ?? named?.id ?? null;
      const trackers = await siteNow(undefined, t.hash, t);
      const ofSite = j?.seed ? true : trackers;
      // Done and followed by no job: a private site's pack imported only seeds now (the seeding guard removes it later),
      // not a download. Any other stays listed: nobody imports it and nobody deletes it.
      if (!j && t.progress >= 1 && ofSite !== false) continue;
      out.push({
        ...common,
        id: `pack-${t.hash}`,
        libraryId: seriesId,
        poster: named ? image(named, 'poster') : packPoster(seriesId),
        hash: t.hash,
        title: j?.show ?? none?.show ?? named?.title ?? t.name ?? '',
        seriesPack: what(j),
        ...seasonsOf(j?.title ?? t.name),
        release: j?.title ?? t.name ?? '',
        progress: t.progress,
        size: t.size ?? 0,
        timeleft: etaSpan(t.eta),
        speed: t.dlspeed,
        seeds: t.num_seeds,
        position: t.priority > 0 ? t.priority : null,
        privateSite: ofSite,
        phase: packPhase(j),
        verdict: judge({ job: j, listRead: true, torrent: t, trackers, bring: bringOf(t.hash), ...(none ? { none: { why: none.why } } : {}) }),
      });
    }
    return out;
  };

  // Home's list: the last whole one at once while the next is asked for (engines/kept.ts). Whole: both queues and the
  // download program's list answered. Engines stopped, held or starting are their own answer (never an old list).
  app.get('/api/activity', async (_req, reply) => {
    const s = await kept.serve('GET /api/activity', '', async () => {
      const e = stack.engines();
      const q = ask.request();
      // Each within a page's limit, and each "not read" when its engine is silent (asked once, not by every look).
      // With both queues silent the answer also says what the engines' host says (below). Asked after them, that was a
      // second wait on top of the first (ten seconds on Nov 16): when the queues have not answered after a fifth of their time, the
      // host is asked beside them. With engines that answer, nothing more is asked than before.
      let hostAsked: Promise<Awaited<ReturnType<typeof stack.status>> | null> | null = null;
      const askHost = () => (hostAsked ??= q.known('host', () => stack.status()));
      const early = setTimeout(askHost, ask.limitMs / 5);
      const [[movies, tv], transfer, listed] = await Promise.all([
        pageQueues(q),
        q.known('downloads', (ms) => e.qbit.transferInfo(ms)),
        q.known('downloads', (ms) => e.qbit.torrents(ms) as unknown as Promise<Row[]>),
      ]).finally(() => clearTimeout(early));
      // An empty list while the queues hold downloads or packs are followed: qBittorrent has just started and not
      // loaded them yet. Read as "not read", like no answer (seriespacks.ts reads it the same way).
      const followsPacks = (opts.state?.get<PackJob[]>('packs.series') ?? []).some((j) => j.hash);
      const expected = followsPacks || [...movies.records, ...tv.records].some((r) => r.downloadId);
      const rows = listed && (listed.length || !expected) ? listed : null;
      const byHash = new Map((rows ?? []).map((t) => [t.hash.toLowerCase(), t]));
      // A pack taken for some episodes only: those are the downloads, not the whole season.
      const partial = opts.state ? (await import('../engines/partialpack.ts')).partialSelection(opts.state) : new Map<string, Set<number>>();
      const { reallyWanted } = await import('../engines/partialpack.ts');
      const really = (r: QueueRecord) => reallyWanted(partial, r);
      const map = (kind: Kind) => async (r: QueueRecord) => {
        const t = r.downloadId ? byHash.get(r.downloadId.toLowerCase()) : undefined;
        return {
          id: `${kind}-${r.id}`,
          queueId: r.id,
          kind,
          source: kind === 'movie' ? ('movies' as const) : ('tv' as const),
          libraryId: kind === 'movie' ? (r.movieId ?? null) : (r.seriesId ?? null),
          episodeId: r.episodeId ?? null,
          hash: r.downloadId ?? null,
          title: kind === 'movie' ? (r.movie?.title ?? r.title) : (r.series?.title ?? r.title),
          subtitle: r.episode ? `S${String(r.episode.seasonNumber).padStart(2, '0')}E${String(r.episode.episodeNumber).padStart(2, '0')} · ${r.episode.title}` : null,
          poster: r.movie ? image(r.movie, 'poster') : r.series ? image(r.series, 'poster') : null,
          release: r.title,
          quality: r.quality?.quality.name ?? null,
          progress: progressOf(r) as number | null,
          size: r.size as number | null,
          status: r.trackedDownloadState === 'downloading' && t?.state === 'queuedDL' ? 'queued' : (r.trackedDownloadState ?? r.status),
          timeleft: r.timeleft ?? null,
          speed: (t?.dlspeed ?? 0) as number | null,
          // Waiting in line has no sources yet by definition: no "0 sources" for those.
          seeds: t && t.state !== 'queuedDL' ? t.num_seeds : null,
          position: t && t.priority > 0 ? t.priority : null,
          error: r.errorMessage || summarizeMessages(r.statusMessages?.flatMap((m) => m.messages) ?? []),
          privateSite: await siteNow(r.indexer, r.downloadId, t),
          // "Add to the library" was asked for this download in the last 15 minutes (engines/manualimport.ts).
          // Asked a moment ago, or its files still being put in their own episodes (a try may run long after the
          // first fifteen minutes): "being added" as long as the placement is open.
          adding: !!manualSent(opts.state, r.downloadId) || placedOpen(opts.state, r.downloadId),
          // Asked, its time is over, and the download is still here: the engine did not carry it out. Said on the card.
          notAdded: !!manualNotDone(opts.state, r.downloadId),
          // A season's files wait for this download before they are put in their own episodes (engines/seasonwait.ts).
          ...(kind === 'tv' && opts.state && r.seriesId != null && r.episodeId != null && waitingFor(opts.state, r.seriesId, r.episodeId) ? { seasonWait: waitingFor(opts.state, r.seriesId, r.episodeId) } : {}),
          // Something to search for in its place: the movie, or the episode.
          searchable: kind === 'movie' ? !!r.movieId : r.episodeId != null,
          // The engine grabbed it from a site it names (a download CineHarbor took itself names none).
          grabbed: !!r.indexer?.trim(),
          // Every file already in the library (the cleaner releases it within half an hour).
          // (Only when this episode really has its file: a pack can have "already imported" for some files while
          // one of its episodes was never imported.)
          ...(r.statusMessages && alreadyInLibrary(r.statusMessages.flatMap((m) => m.messages)) && (kind === 'movie' || r.episode?.hasFile) ? { status: 'inLibrary', error: null } : {}),
        };
      };
      // The verdict (verdict.ts): the facts are gathered once for the whole answer, with no call to any engine.
      const { verdictOf } = await import('../engines/verdict.ts');
      const { junkDownloads, movieImportTried } = await import('../engines/stalled.ts');
      const { blockedButImported } = await import('../engines/queuemsg.ts');
      const { downloadsPaused } = await import('../engines/pause.ts');
      const fs = await import('node:fs');
      const now = Date.now() / 1000;
      const memory = duty().memory(opts.state);
      const root = settings.get().libraryRoot;
      // The cleaner does nothing while downloads are paused, and nothing about junk without the library disk.
      const cleaner = { paused: !!opts.state && downloadsPaused(opts.state), diskAway: !root || !fs.existsSync(root) };
      // A season pack a one-episode job is letting go (`releasing`): by its torrent, or its name until that is known.
      const { norm } = await import('../engines/partialpack.ts');
      const letGo = new Set((opts.state?.get<{ title: string; hash?: string; releasing?: number }[]>('packs.partial') ?? []).filter((j) => j.releasing).flatMap((j) => [`title:${norm(j.title)}`, ...(j.hash ? [j.hash.toLowerCase()] : [])]));
      const listRead = !!rows;
      const judgePack = (f: Omit<PackFacts, 'source' | 'memory'>) => verdictOf({ source: 'pack', memory, ...f }, now);
      const packs = await seriesPackItems(rows, judgePack);
      // A private site's season pack taken out of the shows engine's queue before its import (engines/packhold.ts): it has no
      // record there any more, and Home would say nothing of a download that goes on for days. Its own card, from its
      // torrent, for as long as the download program has it (not listed, or the list not read: no card).
      const { heldPacks } = await import('../engines/packhold.ts');
      const { heldVerdict } = await import('../engines/verdict.ts');
      const inQueue = new Set(tv.records.map((r) => r.downloadId?.toLowerCase()));
      const heldItems = (opts.state ? heldPacks(<T,>(k: string) => opts.state!.get<T>(k)) : []).flatMap((h) => {
        const t = byHash.get(h.hash);
        if (!t || inQueue.has(h.hash)) return [];
        return [{
          id: `held-${h.hash}`, queueId: -1, kind: 'tv' as Kind, source: 'pack' as const, libraryId: h.seriesId, episodeId: null, hash: h.hash,
          title: h.show ?? h.title, subtitle: `S${String(h.season).padStart(2, '0')}`, poster: packPoster(h.seriesId), release: h.title, quality: null,
          progress: t.progress, size: t.size ?? 0, status: t.progress < 1 ? 'downloading' : 'completed',
          timeleft: t.progress < 1 ? etaSpan(t.eta) : null,
          speed: t.dlspeed, seeds: t.num_seeds, position: t.priority > 0 ? t.priority : null, error: null, privateSite: true, searchable: false, grabbed: false,
          verdict: heldVerdict(t, memory),
        }];
      });
      const keyOf = (r: QueueRecord) => r.downloadId?.toLowerCase() ?? `#${r.id}`;
      const placedFacts = (p: import('../engines/placebytitle.ts').PlacedRecord | null) => (p ? { files: p.files.length, complete: p.complete, ...(placedHolds(p, Date.now()) ? { holds: true as const } : {}), ...(p.checked ? { checked: p.checked } : {}), ...(p.missing ? { missing: p.missing } : {}), ...(p.placed != null ? { placed: p.placed } : {}), ...(p.notPlaced ? { notPlaced: p.notPlaced } : {}) } : undefined);
      const judged = async (kind: Kind, records: QueueRecord[], shown: QueueRecord[]) => {
        const items = await Promise.all(shown.map(map(kind)));
        // The cleaner's own predicates, asked over the whole queue as the cleaner asks them.
        const junk = new Map<string, ('fake' | 'upscale' | 'not_upgrade')[]>();
        for (const { rec, why } of junkDownloads(records)) junk.set(keyOf(rec as QueueRecord), [...(junk.get(keyOf(rec as QueueRecord)) ?? []), why]);
        // The titles of the shows' episodes, from the records themselves (`includeEpisode`): a file refused for the
        // library's joined file counts only when its name carries its own episode's title (queuemsg.ts `lookAtFiles`).
        const titlesOf = (id: number | undefined) => records.filter((r) => r.seriesId === id && r.episode).map((r) => r.episode!);
        const { placedOf, placedSays } = await import('../engines/placebytitle.ts');
        const { countedSeasons, torrentFilesIfKnown } = await import('../engines/packcounted.ts');
        const released = new Set(kind === 'tv' ? blockedButImported(records, titlesOf, placedSays(opts.state)).map((g) => g.downloadId) : []);
        const all = new Map<string, QueueRecord[]>();
        for (const r of records) all.set(keyOf(r), [...(all.get(keyOf(r)) ?? []), r]);
        const listedOf = new Map<string, typeof items>();
        for (const [i, r] of shown.entries()) listedOf.set(keyOf(r), [...(listedOf.get(keyOf(r)) ?? []), items[i]]);
        const verdicts = new Map<string, Verdict>();
        for (const [i, r] of shown.entries()) {
          const key = keyOf(r);
          if (!verdicts.has(key)) {
            const recs = all.get(key) ?? [r];
            const listedHere = listedOf.get(key) ?? [];
            const t = r.downloadId ? byHash.get(key) : undefined;
            // A blocked pack of a show: whether it counts the season otherwise than the library, told by its own files
            // (engines/packcounted.ts). Never waited for here (rule 8): a list not read yet is asked for in the
            // background, and the next look, five seconds later, has it; until then nothing is said on a guess.
            let counted: boolean | undefined;
            if (kind === 'tv' && r.downloadId && !released.has(key) && recs.length >= 3 && recs.some((x) => x.trackedDownloadState === 'importBlocked')) {
              const files = torrentFilesIfKnown(e.qbit, key);
              const eps = recs.filter((x) => x.episode && x.episodeId != null).map((x) => ({ id: x.episodeId!, seasonNumber: x.episode!.seasonNumber, episodeNumber: x.episode!.episodeNumber, title: x.episode!.title }));
              if (files) counted = countedSeasons(files, eps).length > 0;
            }
            const facts: QueueFacts = {
              source: kind === 'movie' ? 'movies' : 'tv',
              records: recs,
              allListedInLibrary: listedHere.every((x) => x.status === 'inLibrary'),
              junk: junk.get(key) ?? [],
              blockedButImported: released.has(key),
              listRead,
              torrent: t,
              trackers: await siteNow(undefined, r.downloadId, t),
              releasing: letGo.has(key) || recs.some((x) => letGo.has(`title:${norm(x.title)}`)),
              cleaner,
              memory,
              // What the cleaner did with a movie it imports itself, in this run of Core (its own memory, read as it is).
              movieImport: kind === 'movie' && r.downloadId ? movieImportTried(r.downloadId) : undefined,
              // A misnumbered pack put in its own episodes (placebytitle.ts): what was sent, and what came in.
              placed: kind === 'tv' ? placedFacts(placedOf(opts.state, r.downloadId)) : undefined,
              ...(counted ? { counted } : {}),
            };
            verdicts.set(key, verdictOf(facts, now));
          }
          (items[i] as { verdict?: Verdict }).verdict = verdicts.get(key);
        }
        return items;
      };
      const base = [...(await judged('movie', movies.records, movies.records)), ...(await judged('tv', tv.records, tv.records.filter(really)))];
      // A whole-show pack: the show's poster, from any other download of it, else its own (read from the show).
      for (const p of packs) p.poster = base.find((x) => x.kind === 'tv' && x.libraryId === p.libraryId && x.poster)?.poster ?? p.poster ?? null;
      const items = [...base, ...packs, ...heldItems];
      // Queue order: positioned torrents first (1 = next), then finished/importing ones.
      items.sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9) || (b.progress ?? 0) - (a.progress ?? 0));
      // Both engines silent: the list is unknown, not empty. Home must not say "nothing downloading" then. With
      // the engines running it is "silent" (slow, a big scan): "down" only when they failed to start or stopped.
      let engines: 'ok' | 'starting' | 'held' | 'down' | 'silent' = 'ok';
      if (movies.failed && tv.failed) {
        const st = await askHost();
        const phase = st?.phase;
        const stopped = (st?.containers ?? []).some((c) => /^(sonarr|radarr)$/.test(c.service) && c.state !== 'running');
        // Being brought up by the manager itself (a start, its own "up" of a moment ago, the try that follows a failed
        // start by itself): "starting", never "down" (`comingUp`, the rule of Home's health line).
        const onItsWay = !!st && comingUp(st);
        engines = stack.holds().length ? 'held' : phase === 'ready' ? (stopped ? (onItsWay ? 'starting' : 'down') : 'silent') : phase && (phase !== 'error' || onItsWay) ? 'starting' : 'down';
      }
      return {
        // Null when qBittorrent did not give them: "0 B/s" would be a claim.
        downloadSpeed: transfer?.dl_info_speed ?? null,
        uploadSpeed: transfer?.up_info_speed ?? null,
        items,
        engines,
        sources: { movies: !movies.failed, tv: !tv.failed, torrents: !!rows },
      };
    }, (v) => (v.engines === 'silent' || (v.engines === 'ok' && !(v.sources.movies && v.sources.tv && v.sources.torrents)) ? 'silent' : v.engines === 'ok' ? 'whole' : 'own'));
    return marked(reply, s);
  });

  type Answer = { status: number; body: Record<string, unknown> };

  /**
   * Remove a movie or show from the library. files: "unsorted" moves its files to the Organize folder
   * (a wrong match — the file gets identified again there), "delete" deletes them, "keep" leaves them.
   * Refused while it still has downloads in the queue (cancel those first; the private site rules apply there).
   * The one way a title leaves the library from a page: the plain removal and "stop and remove" both come here.
   * `lastLook`: the caller's one more look at what plays, made right before the engine is asked to let go (the reads
   * above can take a minute and more, and a player that began the title meanwhile would lose its file). An answer
   * from it is the removal's answer and nothing is removed; null goes on. Nothing is changed in the engine before
   * it, and no other `await` stands between it and the engine's call.
   */
  const removeTitle = async (kind: Kind, id: number, files: 'unsorted' | 'delete' | 'keep', lastLook?: () => Promise<Answer | null>): Promise<Answer> => {
    const e = stack.engines();
    const c = kind === 'movie' ? e.radarr : e.sonarr;
    // A queue that cannot be read is not an empty one: a download for this title may be running, and removing
    // the title then leaves that download with nothing to import into. Nothing is removed on a guess.
    const queue = await c.get<{ records: { movieId?: number; seriesId?: number }[] }>('/queue?pageSize=2000', 60_000).catch(() => null);
    if (!queue) return { status: 503, body: { error: 'queue_unavailable' } };
    if (queue.records.some((r) => (kind === 'movie' ? r.movieId : r.seriesId) === id)) return { status: 409, body: { error: 'in_queue' } };
    const one = kind === 'movie' ? `/movie/${id}` : `/series/${id}`;
    const item = await c.get<{ path?: string; title: string; tmdbId?: number; tvdbId?: number; imdbId?: string; hasFile?: boolean; statistics?: { episodeFileCount?: number } }>(one);
    const root = settings.get().libraryRoot;
    const fs = await import('node:fs');
    let move: { src: string; dest: string; files: number } | null = null;
    // "Move to Organize" for a title known to have no files: nothing to move, and nothing left to watch.
    let nothingToMove = false;
    if (files === 'unsorted' && item.path && root) {
      const { toHostPath } = await import('../notify/imports.ts');
      const path = await import('node:path');
      const src = toHostPath(item.path, root);
      const roots = (opts.db.prepare(`SELECT value FROM state WHERE key = 'organize.roots'`).get() as { value: string } | undefined)?.value;
      const unsorted = (roots ? (JSON.parse(roots) as string[])[0] : null) ?? path.join(path.dirname(root), 'unsorted');
      const walk = (d: string): number => fs.readdirSync(d, { withFileTypes: true }).reduce((n, x) => n + (x.isDirectory() ? walk(path.join(d, x.name)) : 1), 0);
      const found = fs.existsSync(src) ? walk(src) : 0;
      // Its files are not where Core looks (the disk is away, or it is not mounted there): removing it now
      // would leave them in the library folder, followed by nothing. Only a title known to have no files goes.
      const noFiles = kind === 'movie' ? item.hasFile === false : item.statistics?.episodeFileCount === 0;
      if (!found && !noFiles) return { status: 409, body: { error: 'folder_not_found' } };
      nothingToMove = !found;
      if (found) {
        // Whatever can stop the move is asked BEFORE the engine lets go of the title: after it, a move that
        // failed would leave the folder in the library with nothing pointing at it.
        const { makeDirOnDisk } = await import('../system/disks.ts');
        try {
          // Never a folder in the place of a disk that is away (the Organize folder can be on another disk).
          makeDirOnDisk(unsorted);
        } catch {
          return { status: 409, body: { error: 'disk_missing' } };
        }
        // On another disk than the Organize folder: a folder cannot be renamed from one disk to another.
        if (fs.statSync(src).dev !== fs.statSync(unsorted).dev) return { status: 409, body: { error: 'other_disk' } };
        // A free name: the same title removed twice in a day must not stumble over the first time's folder.
        const base = `${path.basename(src)} (removed ${new Date().toISOString().slice(0, 10)}`;
        let dest = path.join(unsorted, `${base})`);
        for (let n = 2; fs.existsSync(dest); n++) dest = path.join(unsorted, `${base}, ${n})`);
        move = { src, dest, files: found };
      }
    }
    // The engine lets go of the title first, then its files are moved. The other way round, a delete that
    // failed (or a restart in between) left the title in the engine with its files gone: shown as missing,
    // and downloaded again when followed. This way the worst case is a folder left in the library.
    const refused = lastLook ? await lastLook() : null;
    if (refused) return refused;
    try {
      await c.delete(kind === 'movie' ? `${one}?deleteFiles=${files === 'delete'}&addImportExclusion=false` : `${one}?deleteFiles=${files === 'delete'}&addImportListExclusion=false`);
    } catch (err) {
      // A failed answer is not a "no": the engine may have let go anyway (it answered after the time limit).
      // Asked again; still there: nothing changed, and its own error goes to the screen.
      const { confirmLetGo } = await import('../organize/cleanup.ts');
      try {
        await confirmLetGo(c, one, !(err instanceof HttpError), err);
      } catch (still) {
        if (still instanceof Error && still.message === 'delete_unconfirmed') return { status: 503, body: { error: 'delete_unconfirmed' } };
        throw still;
      }
    }
    let moved = 0;
    if (move) {
      try {
        fs.renameSync(move.src, move.dest);
        moved = move.files;
      } catch (err) {
        // Unexpected (the checks above passed a moment ago): the title is gone from the engine and its files
        // are still in its folder. Said as it is, with the folder, so they are not lost from sight.
        app.log.error(`Removed from library: ${item.title} — its files could not be moved to the Organize folder (${err instanceof Error ? err.message : err}); they are still in ${move.src}`);
        return { status: 500, body: { error: 'removed_not_moved', folder: move.src } };
      }
    }
    // Told afterwards, never failing the removal: "Recently watched" leaves the title out once its files went
    // away (Plex keeps listing it until its next scan), and Plex is asked to scan the folder they were in.
    // Files kept: Plex still plays them, so the row stays; only the list's memory of the library is dropped.
    {
      const { titleRemoved } = await import('../plex/history.ts');
      const { toHostPath } = await import('../notify/imports.ts');
      const folder = files === 'delete' ? (item.path && root ? toHostPath(item.path, root) : null) : moved ? move!.src : null;
      // Gone from the library's folder: deleted, moved to Organize, or there were none. A "move to Organize" that
      // moved nothing because nobody could say where the files are (no library folder set, no folder named by the
      // engine) leaves them where Plex still plays them: the row stays, as for files kept.
      const filesGone = files === 'delete' || moved > 0 || nothingToMove;
      titleRemoved(opts.state, { kind, tmdbId: item.tmdbId, tvdbId: item.tvdbId, imdbId: item.imdbId, filesGone, folder });
    }
    // "Organize media" history: these files are no longer filed under this title.
    const ext = item as { tmdbId?: number; tvdbId?: number };
    if (kind === 'movie' && ext.tmdbId) opts.db.prepare(`UPDATE organize_items SET status = 'removed' WHERE kind = 'movie' AND tmdb_id = ? AND status = 'done'`).run(ext.tmdbId);
    if (kind === 'tv' && ext.tvdbId) opts.db.prepare(`UPDATE organize_items SET status = 'removed' WHERE kind = 'tv' AND tvdb_id = ? AND status = 'done'`).run(ext.tvdbId);
    app.log.info(`Removed from library: ${item.title} (${kind}, files: ${files}${moved ? `, ${moved} file(s) moved to the Organize folder` : ''})`);
    return { status: 200, body: { ok: true, moved } };
  };

  /**
   * What plays now, from Plex (the mini player's own reading of the sessions and of the TVs CineHarbor follows),
   * with each one's page in this app. Null: Plex is not connected or did not answer. A test hands its own.
   */
  const playing: PlayingSource | null = opts.playing ?? (secrets && opts.state ? whatPlays.from(secrets, opts.state, stack, (m) => app.log.info(m)) : null);
  /** The page of what a player plays is this title (a film, any episode of a show, or `ep` of it). */
  const plays = (x: PlayingTitle, kind: Kind, id: number, ep?: { season: number; episode: number } | null) =>
    !!x.page && x.page.kind === kind && x.page.id === id && (!ep || (x.page.season === ep.season && x.page.episode === ep.episode));
  /**
   * One more look at what plays, right before files are taken. It ends within 10 s (`lookMs`): a look that failed, or
   * did not end in that time, has told nothing (null).
   */
  const lookNow = (from: PlayingSource): Promise<PlayingTitle[] | null> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), from.lookMs ?? 10_000)));
    return Promise.race([from.now().catch(() => null), late]).finally(() => clearTimeout(timer));
  };

  app.post<{ Body: { kind: Kind; id: number; files: 'unsorted' | 'delete' | 'keep' } }>('/api/library/remove', async (req, reply) => {
    const { kind, id, files } = req.body ?? ({} as never);
    if (!id || !['movie', 'tv'].includes(kind) || !['unsorted', 'delete', 'keep'].includes(files)) return reply.code(400).send({ error: 'bad_request' });
    // Deleting or moving the files takes them from under a player that plays them (the TV ends with Plex's
    // "Playback Error"): refused while this film, or any episode of this show, plays. Files kept: the engine lets go,
    // the viewing goes on. What plays cannot be told: as before — this protects a viewing, it is not what keeps
    // files safe.
    if (files !== 'keep' && playing) {
      const now = await playing.now().catch(() => null);
      const on = now?.find((x) => plays(x, kind, Number(id)));
      if (on) return reply.code(409).send({ error: 'playing', tv: on.name, player: on.player });
    }
    // And once more right before the engine is asked to take the files: its queue can take a minute to read, and a
    // player that began the title meanwhile gets the same refusal. Cannot tell: it goes on, as at the first look.
    const lastLook =
      files !== 'keep' && playing
        ? async (): Promise<Answer | null> => {
            const on = (await lookNow(playing))?.find((x) => plays(x, kind, Number(id)));
            return on ? { status: 409, body: { error: 'playing', tv: on.name, player: on.player } } : null;
          }
        : undefined;
    const r = await removeTitle(kind, Number(id), files, lastLook);
    return reply.code(r.status).send(r.body);
  });

  /** An episode as the show engine lists it for a show (`GET /episode?seriesId=`). */
  type SeriesEpisode = { id: number; seriesId: number; seasonNumber: number; episodeNumber: number; episodeFileId?: number; monitored?: boolean };
  const label = (x: { seasonNumber: number; episodeNumber: number }) => `S${String(x.seasonNumber).padStart(2, '0')}E${String(x.episodeNumber).padStart(2, '0')}`;

  /**
   * One episode's FILE leaves the library: every episode on that file (a double episode is one file for two) stops
   * being followed, the engine is read again to see that it took that, and only then the file is deleted — in that
   * order, so a restart or a failure in between leaves a file, never an episode the engine downloads again. Its own
   * refusals: the queue unreadable, or a download of any episode of the file in it. Plex is asked to look at the
   * folder again. The show and its other episodes stay; Recently watched has no record per episode (its row goes
   * once Plex has looked). `file`: the file and its episodes as read before the stop.
   * `looks`: the caller's one more look at what plays, made twice — right before the unfollow (nothing is changed
   * yet) and right before the file is deleted. An answer from either is the removal's answer; null goes on.
   * An unfollow whose answer was lost (it failed, or was cut) is decided by the same read: every episode of the file
   * explicitly "not followed" means the engine took it and the removal goes on; otherwise its own failure is the answer.
   */
  const removeEpisode = async (
    seriesId: number,
    episodeId: number,
    file: { id: number; episodes: number[] },
    title: string,
    looks?: { beforeUnfollow(): Promise<Answer | null>; beforeDelete(): Promise<Answer | null> },
  ): Promise<Answer> => {
    const s = stack.engines().sonarr;
    const queue = await s.get<{ records: { episodeId?: number }[] }>('/queue?pageSize=2000', 60_000).catch(() => null);
    if (!queue) return { status: 503, body: { error: 'queue_unavailable' } };
    if (queue.records.some((r) => r.episodeId !== undefined && file.episodes.includes(r.episodeId))) return { status: 409, body: { error: 'in_queue' } };
    const early = looks ? await looks.beforeUnfollow() : null;
    if (early) return early;
    // `lost`: the unfollow's request failed or was cut. The engine may have taken it all the same.
    let lost: { err: unknown } | null = null;
    await s.put('/episode/monitor', { episodeIds: file.episodes, monitored: false }).catch((err) => void (lost = { err }));
    const unlessLost = (answer: Answer): Answer => {
      if (lost) throw (lost as { err: unknown }).err;
      return answer;
    };
    // Read again after the unfollow (rule 3): the episode is still this show's and still on that file, the file holds
    // no episode that was not asked about, and the engine follows none of them any more. Otherwise nothing is deleted.
    // From here on the episodes are no longer followed: a file kept now is said as such (`unfollowed_kept`), never
    // as "nothing was removed".
    const now = await s.get<SeriesEpisode[]>(`/episode?seriesId=${seriesId}`, 30_000).catch((err) => err as Error);
    if (now instanceof Error || !Array.isArray(now)) {
      app.log.warn(`Stop and remove: ${title} — ${lost ? 'the unfollow got no answer' : 'the episodes were unfollowed'}, and the read after it got no answer (${now instanceof Error ? now.message : 'no list'}): the file is not deleted`);
      return unlessLost({ status: 503, body: { error: 'unfollowed_kept' } });
    }
    const asked = now.find((x) => x.id === episodeId);
    const moved = !asked || asked.seriesId !== seriesId || asked.episodeFileId !== file.id || now.some((x) => x.episodeFileId === file.id && !file.episodes.includes(x.id));
    if (moved) {
      app.log.warn(`Stop and remove: ${title} — ${lost ? 'the unfollow got no answer' : 'the episodes were unfollowed'}, and the file changed meanwhile: it is not deleted`);
      return unlessLost({ status: 409, body: { error: 'unfollowed_kept' } });
    }
    // Only an explicit "not followed" lets the file go: a missing mark is "could not find out" (rule 5).
    const followed = now.filter((x) => file.episodes.includes(x.id) && x.monitored !== false);
    if (followed.length) {
      app.log.warn(`Stop and remove: the engine still follows ${followed.map(label).join(', ')} of ${title} — its file is not deleted`);
      return unlessLost({ status: 502, body: { error: 'not_unfollowed' } });
    }
    if (lost) app.log.info(`Stop and remove: ${title} — the unfollow got no answer, and the engine took it (read again): the removal goes on`);
    const labels = now.filter((x) => file.episodes.includes(x.id)).map(label).join(', ');
    const one = `/episodefile/${file.id}`;
    const onDisk = await s.get<{ path?: string }>(one).catch(() => null);
    const late = looks ? await looks.beforeDelete() : null;
    if (late) return late;
    try {
      await s.delete(one);
    } catch (err) {
      const { confirmLetGo } = await import('../organize/cleanup.ts');
      try {
        await confirmLetGo(s, one, !(err instanceof HttpError), err);
      } catch (still) {
        if (still instanceof Error && still.message === 'delete_unconfirmed') return { status: 503, body: { error: 'delete_unconfirmed' } };
        throw still;
      }
    }
    const root = settings.get().libraryRoot;
    if (onDisk?.path && root) {
      const { toHostPath } = await import('../notify/imports.ts');
      const { askRemovalScan } = await import('../plex/history.ts');
      askRemovalScan('tv', (await import('node:path')).dirname(toHostPath(onDisk.path, root)));
    }
    app.log.info(`Removed ${file.episodes.length > 1 ? `${file.episodes.length} episodes on one file` : 'one episode'} from the library: ${title} ${labels} (the file deleted; no longer followed)`);
    return { status: 200, body: { ok: true, episodes: file.episodes.length } };
  };

  // "Stop and remove" cut off by a restart: a viewing may have been stopped, and nothing is removed on a restart's
  // guess. The intent is cleared, with one line in the log.
  if (opts.state) {
    const left = opts.state.get<StopRemoveIntent>(STOP_REMOVE);
    if (left) {
      app.log.warn(`Stop and remove: "${left.title}" was cut off by a restart while ${left.phase === 'removing' ? 'removing' : 'stopping the viewing'} — nothing more is done; look at its page`);
      try {
        opts.state.set(STOP_REMOVE, null);
      } catch (err) {
        app.log.warn(`Stop and remove: the leftover intent could not be cleared (${err instanceof Error ? err.message : err})`);
      }
    }
  }

  /** One "stop and remove" at a time for the whole install. */
  let stopRemoving = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /**
   * "Stop and remove": the viewing on `player` is stopped, and the film, the show or one episode of it leaves the
   * library with its files. In this order: one at a time; what plays is read, and the named player must play exactly
   * this title (this episode, when one is named) — the item removed is the one Core finds playing, never the page's
   * word alone; everything the removal refuses is asked before anything is stopped; the intent is saved; every player
   * that plays it is stopped and looked at until none plays it (15 s at most); only then it is removed, with the
   * removal's own code. A player still playing it: nothing is removed.
   */
  app.post<{ Body: { kind?: Kind; id?: number; episodeId?: number | null; player?: string; fileEpisodes?: number } }>('/api/library/stop-remove', async (req, reply) => {
    const b = req.body ?? {};
    const kind = b.kind;
    const id = Number(b.id);
    const episodeId = b.episodeId == null ? null : Number(b.episodeId);
    const player = typeof b.player === 'string' ? b.player : '';
    const whole = (n: number) => Number.isInteger(n) && n > 0;
    // Only this episode: how many episodes the question showed for its file (what the owner was asked about).
    const fileEpisodes = typeof b.fileEpisodes === 'number' ? b.fileEpisodes : NaN;
    if ((kind !== 'movie' && kind !== 'tv') || !whole(id) || !player || (episodeId !== null && (kind !== 'tv' || !whole(episodeId) || !whole(fileEpisodes)))) return reply.code(400).send({ error: 'bad_request' });
    if (!playing || !opts.state) return reply.code(503).send({ error: 'playing_unknown' });
    if (stopRemoving) return reply.code(409).send({ error: 'busy' });
    stopRemoving = true;
    try {
      const r = await stopAndRemove(kind, id, episodeId === null ? null : { id: episodeId, fileEpisodes }, player, playing, opts.state);
      return reply.code(r.status).send(r.body);
    } finally {
      stopRemoving = false;
    }
  });

  const stopAndRemove = async (kind: Kind, id: number, asked: { id: number; fileEpisodes: number } | null, player: string, playing: PlayingSource, state: StateStore): Promise<Answer> => {
    const episodeId = asked ? asked.id : null;
    const e = stack.engines();
    const c = kind === 'movie' ? e.radarr : e.sonarr;
    // The episode asked about, as the engine numbers it: what plays is compared with it.
    let ep: { season: number; episode: number } | null = null;
    if (episodeId !== null) {
      const x = await e.sonarr.get<{ seriesId: number; seasonNumber: number; episodeNumber: number }>(`/episode/${episodeId}`, 30_000).catch((err) => err as Error);
      // Could not be read: said as such (`not_read`), never as a queue that could not be read.
      if (x instanceof Error) return x instanceof HttpError && x.status === 404 ? { status: 400, body: { error: 'bad_request' } } : { status: 503, body: { error: 'not_read' } };
      if (x.seriesId !== id) return { status: 400, body: { error: 'bad_request' } };
      ep = { season: x.seasonNumber, episode: x.episodeNumber };
    }
    // What plays now. The named player must play exactly this: a page's word alone removes nothing.
    const seen = await playing.now().catch(() => null);
    if (!seen) return { status: 503, body: { error: 'playing_unknown' } };
    const first = seen.find((x) => x.player === player);
    if (!first) return { status: 409, body: { error: 'changed', tv: '' } };
    if (!first.page) return { status: 503, body: { error: 'playing_unknown' } };
    if (!plays(first, kind, id, ep)) return { status: 409, body: { error: 'changed', tv: first.name } };
    // The named player as last seen: at this look, and again at the look right before the stop.
    let mine: PlayingTitle = first;
    // One episode: what is deleted is its FILE, so every episode on that file is part of it (a double episode). Read
    // before anything is stopped; a file the engine does not know refuses (`no_file`), nothing guessed.
    let file: { id: number; episodes: number[] } | null = null;
    // Every episode on that file, by season and number (what plays is compared with them): the file is the unit.
    let onFile: { season: number; episode: number }[] = [];
    if (asked) {
      const all = await e.sonarr.get<SeriesEpisode[]>(`/episode?seriesId=${id}`, 30_000).catch(() => null);
      const one = Array.isArray(all) ? all.find((x) => x.id === asked.id) : undefined;
      if (!all || !one) return { status: 503, body: { error: 'not_read' } };
      if (!one.episodeFileId) return { status: 409, body: { error: 'no_file' } };
      const same = all.filter((x) => x.episodeFileId === one.episodeFileId);
      file = { id: one.episodeFileId, episodes: same.map((x) => x.id) };
      onFile = same.map((x) => ({ season: x.seasonNumber, episode: x.episodeNumber }));
      // The question showed another number of episodes for this file: the owner was not asked about this.
      if (file.episodes.length !== asked.fileEpisodes) return { status: 409, body: { error: 'changed', tv: mine.name } };
    }
    // The keys of what the players that play it play (the named player's first; the others' once they are known).
    let keys = new Set([mine.ratingKey]);
    /**
     * How a player stands to what was asked: it plays it (`asked`), it plays another episode of the asked episode's
     * file (`file`), it does not (`no`), or that cannot be told (`unknown`). By its page in this app when that is
     * known. A player whose page could not be told is judged by what Plex itself says of its item, against the named
     * player's own item (whose page is known): the same item's key plays the same thing; for a show, the same show's
     * key; for one episode, the same show's key and the numbers of an episode on the file. Plex said nothing about
     * the item, or gave no numbers: cannot tell. A film asked and another item's key: it does not play the film.
     */
    const stands = (x: PlayingTitle): 'asked' | 'file' | 'no' | 'unknown' => {
      if (keys.has(x.ratingKey)) return 'asked';
      // One episode asked, and a page that names this show and no episode: which episode it plays is not on the page.
      // It is judged by Plex's numbers like a player with no page (the show is known), never taken as "not the file".
      const bare = !!ep && !!x.page && x.page.kind === kind && x.page.id === id && (x.page.season == null || x.page.episode == null);
      if (x.page && !bare) return plays(x, kind, id, ep) ? 'asked' : onFile.some((o) => plays(x, kind, id, o)) ? 'file' : 'no';
      if (kind === 'movie') return 'no';
      const it = x.item;
      if (!it) return 'unknown';
      if (it.kind === 'movie') return bare ? 'unknown' : 'no';
      if (!bare) {
        const show = mine.item?.showKey;
        if (!it.showKey || !show) return 'unknown';
        if (it.showKey !== show) return 'no';
      }
      if (!ep) return 'asked';
      if (it.season === null || it.episode === null) return 'unknown';
      if (it.season === ep.season && it.episode === ep.episode) return 'asked';
      return onFile.some((o) => o.season === it.season && o.episode === it.episode) ? 'file' : 'no';
    };
    /** The episode a player plays, as the page writes one (by its page, else by Plex's numbers, else the asked one). */
    const episodeOn = (x: PlayingTitle) =>
      x.page?.season != null && x.page.episode != null
        ? label({ seasonNumber: x.page.season, episodeNumber: x.page.episode })
        : x.item && x.item.season !== null && x.item.episode !== null
          ? label({ seasonNumber: x.item.season, episodeNumber: x.item.episode })
          : ep
            ? label({ seasonNumber: ep.season, episodeNumber: ep.episode })
            : '';
    // Another player plays another episode of this file: deleting it would end that viewing too. Nothing is stopped
    // and nothing removed; that TV and its episode are named.
    const onOther = seen.find((x) => x.player !== player && stands(x) === 'file');
    if (onOther) return { status: 409, body: { error: 'file_playing', tv: onOther.name, other: episodeOn(onOther) } };
    // Another player of which it cannot be told whether it plays this (rule 5): nothing is stopped.
    if (seen.some((x) => x.player !== player && stands(x) === 'unknown')) return { status: 503, body: { error: 'playing_unknown' } };
    // Everything the removal refuses is asked before anything is stopped: the viewing goes on when it is refused.
    const queue = await c.get<{ records: { movieId?: number; seriesId?: number; episodeId?: number }[] }>('/queue?pageSize=2000', 60_000).catch(() => null);
    if (!queue) return { status: 503, body: { error: 'queue_unavailable' } };
    if (queue.records.some((r) => (file ? r.episodeId !== undefined && file.episodes.includes(r.episodeId) : (kind === 'movie' ? r.movieId : r.seriesId) === id))) return { status: 409, body: { error: 'in_queue' } };
    const item = await c.get<{ title?: string }>(kind === 'movie' ? `/movie/${id}` : `/series/${id}`).catch((err) => err as Error);
    if (item instanceof Error) return item instanceof HttpError && item.status === 404 ? { status: 404, body: { error: 'not_found' } } : { status: 503, body: { error: 'not_read' } };
    const title = item.title ?? `${kind} ${id}`;
    // The reads above can take a minute and more (the show's episodes, the queue, the title), and the first look is
    // that old by now: a TV may have gone on to the next episode, or to another film (rule 3). One more look, right
    // before the intent is saved and the stops go out, with no other `await` between it and the first stop. The named
    // player must still play exactly what was asked, and nobody else may stand in the way, as at the first look; the
    // players to stop are taken from THIS look. A look that told nothing: nothing is stopped.
    const fresh = await lookNow(playing);
    if (!fresh) return { status: 503, body: { error: 'playing_unknown' } };
    const again = fresh.find((x) => x.player === player);
    if (!again) return { status: 409, body: { error: 'changed', tv: '' } };
    if (!again.page) return { status: 503, body: { error: 'playing_unknown' } };
    if (!plays(again, kind, id, ep)) return { status: 409, body: { error: 'changed', tv: again.name } };
    mine = again;
    keys = new Set([mine.ratingKey]);
    const nowOther = fresh.find((x) => x.player !== player && stands(x) === 'file');
    if (nowOther) return { status: 409, body: { error: 'file_playing', tv: nowOther.name, other: episodeOn(nowOther) } };
    if (fresh.some((x) => x.player !== player && stands(x) === 'unknown')) return { status: 503, body: { error: 'playing_unknown' } };
    // Every player that plays it (one episode: that episode), and what each played: a player that goes on playing
    // one of these, or that plays something whose page cannot be told, has not stopped.
    const targets = fresh.filter((x) => x.player === player || stands(x) === 'asked');
    for (const x of targets) keys.add(x.ratingKey);
    const stopped = new Set(targets.map((x) => x.player));
    const at = Date.now();
    const save = (phase: StopRemoveIntent['phase']) => state.set(STOP_REMOVE, { phase, kind, id, ...(episodeId !== null ? { episodeId } : {}), title, players: targets.map((x) => x.name), at, phaseAt: Date.now() } satisfies StopRemoveIntent);
    const clear = () => {
      try {
        state.set(STOP_REMOVE, null);
      } catch (err) {
        app.log.warn(`Stop and remove: the intent could not be cleared (${err instanceof Error ? err.message : err}); it is cleared at the next start`);
      }
    };
    // Saved before anything is stopped (rule 1): a store that cannot save it stops nothing.
    try {
      save('stopping');
    } catch (err) {
      app.log.warn(`Stop and remove: not started — the intent could not be saved (${err instanceof Error ? err.message : err})`);
      return { status: 500, body: { error: 'not_saved' } };
    }
    const what = episodeId !== null && ep ? `${title} S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}` : title;
    app.log.info(`Stop and remove: stopping ${what} on ${targets.map((x) => x.name).join(', ')}`);
    try {
      for (const x of targets) await playing.stop(x.player).catch((err) => app.log.info(`Stop and remove: the stop to ${x.name} failed (${err instanceof Error ? err.message : err})`));
      // Looked at until none of them plays it, 15 s at most. A look that got no answer has told nothing.
      const waitMs = playing.waitMs ?? 15_000;
      const everyMs = playing.everyMs ?? 1_500;
      const until = Date.now() + waitMs;
      // One episode: a player on ANY episode of its file plays it (one that begins the other half meanwhile too).
      const playsIt = (x: PlayingTitle) => stands(x) === 'asked' || stands(x) === 'file';
      /** A player of which a look cannot say that it does not play this: never "stopped". */
      const unsure = (x: PlayingTitle) => stands(x) === 'unknown' || (stopped.has(x.player) && !x.page);
      /**
       * What a look saw: a TV that was sent a stop and still plays it, or plays something whose page cannot be told
       * (`kept`); else a TV that was sent no stop and plays it (`began`); else one that cannot be told (`unsure`).
       */
      const seenIn = (look: PlayingTitle[]): { x: PlayingTitle; how: 'kept' | 'began' | 'unsure' } | null => {
        const kept = look.find((x) => stopped.has(x.player) && (playsIt(x) || !x.page));
        if (kept) return { x: kept, how: 'kept' };
        const began = look.find(playsIt);
        if (began) return { x: began, how: 'began' };
        const dim = look.find(unsure);
        return dim ? { x: dim, how: 'unsure' } : null;
      };
      // `still`: what the last look that got an answer saw; `silent`: the last look got no answer.
      let still: ReturnType<typeof seenIn> = null;
      let silent = false;
      for (;;) {
        await sleep(everyMs);
        const look = await playing.now().catch(() => null);
        silent = !look;
        if (look) {
          still = seenIn(look);
          if (!still) break;
        }
        if (Date.now() >= until) break;
      }
      // Plex did not answer at the end: the stop went out, and whether it worked is not known (`stop_unknown`).
      if (silent) {
        clear();
        app.log.info(`Stop and remove: ${what} — the stop was sent, and Plex did not answer after it (${Math.round(waitMs / 1000)} s): nothing removed`);
        return { status: 503, body: { error: 'stop_unknown', tv: targets[0].name } };
      }
      // A player of which it cannot be told whether it plays this: the same (the wait ran to its end).
      if (still?.how === 'unsure') {
        clear();
        app.log.info(`Stop and remove: ${what} — the stop was sent, and it cannot be told what ${still.x.name} plays (${Math.round(waitMs / 1000)} s): nothing removed`);
        return { status: 503, body: { error: 'stop_unknown', tv: targets[0].name } };
      }
      // A TV that was never sent a stop: it began playing there meanwhile. Never said as "could not stop".
      if (still?.how === 'began') {
        clear();
        app.log.info(`Stop and remove: ${what} was stopped, and meanwhile it began playing on ${still.x.name} — nothing removed`);
        return { status: 409, body: { error: 'began_playing', tv: still.x.name, ...(asked ? { other: episodeOn(still.x) } : {}), stopped: true } };
      }
      if (still) {
        clear();
        app.log.info(`Stop and remove: ${what} is still playing on ${still.x.name} after ${Math.round(waitMs / 1000)} s — nothing removed`);
        return { status: 409, body: { error: 'not_stopped', tv: still.x.name } };
      }
      try {
        save('removing');
      } catch (err) {
        app.log.warn(`Stop and remove: ${what} was stopped, and not removed — the intent could not be saved (${err instanceof Error ? err.message : err})`);
        clear();
        return { status: 500, body: { error: 'not_saved', stopped: true } };
      }
      // One more look right before the files are taken (the removal's own reads can take a minute and more): a player
      // that plays it by then keeps its file. Before anything is changed: `began_playing` with that TV, or, when the
      // look told nothing or cannot tell, `stop_unknown`. After the episodes stopped being followed, right before the
      // file is deleted: the file stays (`unfollowed_kept`).
      const lastLook = async (unfollowed: boolean): Promise<Answer | null> => {
        const look = await lookNow(playing);
        const on = look?.find(playsIt);
        if (look && !on && !look.some(unsure)) return null;
        app.log.info(`Stop and remove: ${what} was stopped, and right before ${unfollowed ? 'its file was deleted' : 'the removal'} ${on ? `it plays on ${on.name}` : 'what plays could not be told'} — ${unfollowed ? 'the file is kept' : 'nothing removed'}`);
        if (unfollowed) return { status: on ? 409 : 503, body: { error: 'unfollowed_kept' } };
        return on ? { status: 409, body: { error: 'began_playing', tv: on.name, ...(asked ? { other: episodeOn(on) } : {}) } } : { status: 503, body: { error: 'stop_unknown', tv: targets[0].name } };
      };
      const r = episodeId !== null && file ? await removeEpisode(id, episodeId, file, title, { beforeUnfollow: () => lastLook(false), beforeDelete: () => lastLook(true) }) : await removeTitle(kind, id, 'delete', () => lastLook(false));
      clear();
      if (r.status !== 200) {
        app.log.info(`Stop and remove: ${what} was stopped, and the removal was refused (${String(r.body.error)})`);
        return { status: r.status, body: { ...r.body, stopped: true } };
      }
      return { status: 200, body: { ...r.body, stopped: targets.map((x) => x.name) } };
    } catch (err) {
      clear();
      const msg = err instanceof Error ? err.message : String(err);
      app.log.warn(`Stop and remove: ${what} — ${msg}`);
      // The engine no longer knows it: it was removed meanwhile (from another device). Said as such, not as a failure.
      if (err instanceof HttpError && err.status === 404) return { status: 404, body: { error: 'not_found', stopped: true } };
      return { status: err instanceof HttpError ? 502 : 500, body: { error: msg, stopped: true } };
    }
  };

  app.post<{ Body: { hash?: string; hashes?: string[]; where: 'top' | 'bottom' | 'up' | 'down' } }>('/api/queue/move', async (req, reply) => {
    const hashes = [...new Set([...(req.body.hashes ?? []), ...(req.body.hash ? [req.body.hash] : [])].filter((h) => /^[0-9a-f]{40}$/i.test(h)))];
    if (!hashes.length) return reply.code(400).send({ error: 'bad_request' });
    // Answered once qBittorrent's list shows the move (3 s at most), so the page's next read draws the new place.
    const { moveAndWatch } = await import('../engines/queuemove.ts');
    const { seen } = await moveAndWatch(stack.engines().qbit, hashes, req.body.where, (m) => app.log.info(m));
    return { ok: true, seen };
  });

  /**
   * Cancel a download. With `blocklist`, that release is never grabbed again and a different
   * version is searched right away (we trigger the search ourselves rather than relying on the
   * engine's redownload, which does nothing when every site is briefly paused).
   * `hash`: the download the tapped card is (a season pack has one record per episode). A download with no record
   * left in the queue answers `gone` and changes nothing: a second tap, the other device, an import meanwhile.
   */
  app.post<{ Body: { kind: Kind; queueId: number; hash?: string | null; blocklist?: boolean; movieId?: number | null; episodeId?: number | null; episodeIds?: number[]; force?: boolean; listOnly?: boolean } }>('/api/queue/remove', async (req, reply) => {
    const e = stack.engines();
    const b = req.body;
    const c = b.kind === 'movie' ? e.radarr : e.sonarr;
    const bl = !!b.blocklist;
    const hash = typeof b.hash === 'string' && b.hash ? b.hash.toLowerCase() : null;
    type Q = { id: number; downloadId?: string; indexer?: string; title?: string; size?: number; sizeleft?: number };
    // The record to work through: the tapped one, else (a season pack) any record of the same download still there.
    const recordOf = (records: Q[]) => records.find((x) => x.id === b.queueId) ?? (hash ? records.find((x) => x.downloadId?.toLowerCase() === hash) : undefined);
    // "Remove from the list" (Dec 9) on a private site's download that only stays to finish its sharing: its records leave the
    // engine's queue, as the cleaner lets such a download go (stalled.ts): the torrent and its files are not touched,
    // nothing is blocklisted, nothing is searched, and the seeding guard is told to delete it once it has seeded
    // (`seed.released`). Only for a torrent known to be from a private site and listed: anything not known changes nothing
    // (a public one let go this way would stay in the download program for ever; it is cancelled with its copy).
    if (b.listOnly) {
      if (!hash || !opts.state) return reply.code(400).send({ error: 'bad_request' });
      const q = await c.get<{ records: (Q & QueueRecord)[] }>('/queue?pageSize=2000&includeEpisode=true', 60_000).catch(() => null);
      if (!q) return reply.code(503).send({ error: 'queue_unavailable' });
      const recs = q.records.filter((x) => x.downloadId?.toLowerCase() === hash);
      if (!recs.length) return { ok: true, gone: true };
      // Only when everything the download holds is already in the library (review, Dec 9), by the cleaner's own tests:
      // every record "not an upgrade", or a show's download whose every file is in (`blockedButImported`). With an
      // episode that did not come in, or a film whose import was blocked, the seeding guard would delete the only copy
      // once it has seeded, and nothing would look for it again: refused, nothing changed.
      const { notAnUpgrade } = await import('../engines/stalled.ts');
      const { blockedButImported } = await import('../engines/queuemsg.ts');
      const { checkPlaced, placedOf: placedRec, placedSays } = await import('../engines/placebytitle.ts');
      // A placement that ended short is looked at again first: what was out may be in by now, and then this is free.
      if (b.kind === 'tv' && placedRec(opts.state, hash)?.checked === 'partial') await checkPlaced(c, opts.state, hash).catch(() => null);
      const titlesOf = (id: number | undefined) => q.records.filter((r) => r.seriesId === id && r.episode).map((r) => r.episode!);
      // A placement of it open or ended short: not everything is in the library, whatever the messages say.
      const placement = placedSays(opts.state);
      const allIn = placement(hash) !== false && (recs.every((r) => notAnUpgrade(r as never)) || (b.kind === 'tv' && blockedButImported(q.records, titlesOf, placement).some((g) => g.downloadId === hash)));
      if (!allIn) return reply.code(409).send({ error: 'not_in_library' });
      const listed = (await e.qbit.torrents().catch(() => null)) as { hash: string; tracker?: string }[] | null;
      const t = listed?.find((x) => x.hash.toLowerCase() === hash);
      if (!t) return reply.code(503).send({ error: 'queue_unavailable' });
      const ofSite = recs.some((x) => siteIndexer(x.indexer ?? '')) ? true : await fromSite(e.qbit, t as never);
      if (ofSite === null) return reply.code(503).send({ error: 'queue_unavailable' });
      if (!ofSite) return reply.code(409).send({ error: 'not_private' });
      // The intent first (rule 1): the guard knows it before the engine lets it go.
      opts.state.set('seed.released', [...new Set([...(opts.state.get<string[]>('seed.released') ?? []), hash])].slice(-500));
      let failed = false;
      for (const r of recs) await c.delete(`/queue/${r.id}?removeFromClient=false&blocklist=false&skipRedownload=true`).catch((err: unknown) => void (failed ||= !(err instanceof HttpError && err.status === 404)));
      if (failed) return reply.code(503).send({ error: 'queue_unavailable' });
      return { ok: true, listOnly: true };
    }
    // Another version is found by an automatic search, which is off while paused: it would be removed and
    // blocklisted with nothing found in its place.
    if (bl && opts.state && (await import('../engines/pause.ts')).downloadsPaused(opts.state)) return reply.code(409).send({ error: 'downloads_paused' });
    let id = b.queueId;
    // A private site: dropping a download past the part its site counts (`dropFrom`) before it has seeded breaks its rules — make the user confirm it.
    // Never on a guess: a queue that does not answer, or a site that cannot be told, deletes nothing. (A minute at
    // most for the queue: away from home the request is cut at 100 seconds.)
    if (!b.force) {
      const q = await c.get<{ records: Q[] }>('/queue?pageSize=2000', 60_000).catch(() => null);
      if (!q) return reply.code(503).send({ error: 'queue_unavailable' });
      const r = recordOf(q.records);
      if (!r) return { ok: true, gone: true };
      id = r.id;
      // What is done over the whole (not 1 minus what is left: 1 - 900/1000 is 0.0999…, and a download exactly at the limit went unasked).
      let progress = r.size ? (r.size - (r.sizeleft ?? r.size)) / r.size : 0;
      let ofSite = siteIndexer(r.indexer ?? '');
      let category: string | undefined; // the torrent's own, when it was looked up: a pack is a pack by it
      // Its sizes tell a download taken only in part (some files switched off): it owes seeding until ratio
      // 1:1, the site counts no hours for it. Not shown (no answer, not listed): the hours are named - the
      // refusal itself does not depend on it.
      let sizes: { hash?: string; size?: number; total_size?: number } = {};
      type T = { hash: string; name?: string; progress: number; tracker?: string; category?: string; size?: number; total_size?: number; ratio?: number; seeding_time?: number };
      // A private site's download CineHarbor took itself (the site's page, its own takes) is listed with no site: the
      // torrent's own trackers tell. Read also for a private site's one, for its sizes (no answer: nothing is refused for it).
      const listed = r.downloadId ? ((await e.qbit.torrents().catch(() => null)) as T[] | null) : null;
      const t = r.downloadId && listed ? listed.find((x) => x.hash.toLowerCase() === r.downloadId!.toLowerCase()) : undefined;
      if (t) sizes = t;
      if (r.downloadId && !ofSite) {
        if (!listed) return reply.code(503).send({ error: 'queue_unavailable' });
        category = t?.category;
        if (t) {
          const is = await fromSite(e.qbit, t);
          if (is === null) return reply.code(503).send({ error: 'queue_unavailable' });
          ofSite = is;
          if (!r.size) progress = t.progress;
        } else if (!listed.length) {
          // An empty list: qBittorrent may still be loading after its own restart, the torrent with it. What
          // `fromSite` already found out decides; else, where the question could be owed, nothing is deleted.
          const known = rememberedSite(r.downloadId);
          if (known === undefined && (progress >= dropFrom(r.indexer) || !r.size)) return reply.code(503).send({ error: 'queue_unavailable' });
          ofSite = !!known;
        }
        // Absent from a list that is not empty: nothing seeds, no question.
      }
      // A record with no size (a magnet before its metadata) tells no progress: qBittorrent's row does, whoever
      // named it the private site. No row to read it from (not read, empty, absent, no download id): it may be past the limit - asked.
      const progressKnown = !ofSite || !!r.size || !!t;
      if (ofSite && !r.size && t) progress = t.progress;
      if (ofSite && (progress >= dropFrom(r.indexer) || !progressKnown)) {
        const d = duty();
        // Asked while it still owes the site as the seeding guard counts it (its hours, or longer when the guard keeps a
        // longer time for it), over qBittorrent's own row. No row to read: owed.
        const o = t ? d.duty({ hash: t.hash, name: t.name ?? r.title ?? '', size: t.size ?? r.size ?? 0, total_size: t.total_size, category: t.category, ratio: t.ratio ?? 0, seeding_time: t.seeding_time ?? 0, tracker: t.tracker, indexer: r.indexer }, d.memory(opts.state)) : null;
        const seeded = !!t && !!o && t.progress >= 1 && !o.untilRatio && o.minutesLeft === 0;
        // With the guard's own hours for it (80, 180 for a season pack), and once it is finished what is left of them.
        const hours = Math.round((o?.minutes ?? d.limits({ name: r.title ?? '', size: r.size ?? 0, category, indexer: r.indexer }).minutes) / 60);
        const left = t && o && t.progress >= 1 && !o.untilRatio ? { minutesLeft: o.minutesLeft } : {};
        if (!seeded) return reply.code(409).send({ error: 'hnr_risk', progress: progressKnown ? Math.round(progress * 100) : null, hours, ...left, ...(d.sizesShown(sizes) && d.downloadedInPart(sizes, d.memory(opts.state)) ? { untilRatio: true } : {}) });
      }
    }
    // The engine's "not found": the record went meanwhile (a second request, the other device). Another record of
    // the same download is cancelled instead; none left: gone, and nothing is searched.
    const del = (n: number) => c.delete(`/queue/${n}?removeFromClient=true&blocklist=${bl}&skipRedownload=true`).then(() => true, (err: unknown) => (err instanceof HttpError && err.status === 404 ? false : Promise.reject(err)));
    if (!(await del(id))) {
      const q = hash ? await c.get<{ records: Q[] }>('/queue?pageSize=2000', 60_000).catch(() => null) : { records: [] as Q[] };
      if (!q) return reply.code(503).send({ error: 'queue_unavailable' });
      const r = q.records.find((x) => x.id !== id && x.downloadId?.toLowerCase() === hash);
      if (!r || !(await del(r.id))) return { ok: true, gone: true };
    }
    if (!bl) return { ok: true, searching: false };
    // Only a search that was really started is said to be on its way.
    const eps = [...new Set([...(b.episodeIds ?? []), ...(b.episodeId ? [b.episodeId] : [])])];
    const search =
      b.kind === 'movie' && b.movieId ? e.radarr.post('/command', { name: 'MoviesSearch', movieIds: [b.movieId] })
      // A season pack: search for every episode it had, not just the first.
      : b.kind === 'tv' && eps.length ? e.sonarr.post('/command', { name: 'EpisodeSearch', episodeIds: eps })
      : null;
    const searching = !!search && (await search.then(() => true, () => false));
    return { ok: true, searching };
  });
}
