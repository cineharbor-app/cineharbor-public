import type { ArrClient } from './arr.ts';
import type { Engines } from './provision.ts';
import { PROFILE_NAME, PROFILE_NAME_SD } from './provision.ts';
import { HttpError } from './http.ts';
import { LIBRARY } from '../stack/layout.ts';
import { tagId } from './diskdownloads.ts';

export type TvMonitor = 'future' | 'latestSeason' | 'all';

export interface ArrItem {
  id?: number;
  title: string;
  year: number;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  [k: string]: unknown;
}

async function profileId(c: ArrClient): Promise<number> {
  const profiles = await c.get<{ id: number; name: string }[]>('/qualityprofile');
  const p = profiles.find((x) => x.name === PROFILE_NAME);
  if (!p) throw new Error('engines_not_configured');
  return p.id;
}

/**
 * Where new movies/shows go (set by the server at start: `LibraryDisks.newItemsHome`). A folder alone (before stage (b)
 * of the disk placement, docs 6.25), or with the disk's tag the POST carries (`disk-<slug>`; none for Main), so the
 * title's grabs go to that disk's client from its very first search.
 */
export type NewHome = { root: string; tag: string | null; settle?: (engineId: number) => void };
export type Origin = import('../system/placement.ts').Origin;
type HomeFn = (kind: 'movie' | 'tv', origin: Origin) => string | NewHome | Promise<NewHome>;
let newItemsRoot: HomeFn = (kind) => `/data/${kind === 'movie' ? LIBRARY.movies : LIBRARY.tv}`;
export const setNewItemsRoot = (fn: HomeFn) => void (newItemsRoot = fn);
async function homeOf(c: ArrClient, kind: 'movie' | 'tv', origin: Origin): Promise<{ root: string; tags: number[]; settle?: (id: number) => void }> {
  const h = await newItemsRoot(kind, origin);
  if (typeof h === 'string') return { root: h, tags: [] };
  return { root: h.root, tags: h.tag ? [await tagId(c, h.tag)] : [], settle: h.settle };
}

/**
 * The routing canary's claim on a film about to be added (system/canary.ts `claim`, docs 6.25): while stage (a) waits
 * with no wanted film that fits, the next film added is homed on the test disk with its tag and added with no search of
 * the engine's own (the canary searches it itself and takes a public release only). `back`: the home it would have had.
 * Null: an ordinary add.
 */
export type CanaryClaim = { root: string; tag: string; added: (engineId: number, title: string, path: string) => void; dropped: () => void };
let canaryClaim: (tmdbId: number, back: string) => CanaryClaim | null = () => null;
export const setCanaryClaim = (fn: typeof canaryClaim) => void (canaryClaim = fn);

const alreadyAdded = (err: unknown) => err instanceof HttpError && err.status === 400 && /already been added|already exists/i.test(err.body);

/**
 * Radarr/Sonarr look a new title up on their own metadata servers, which sometimes stop answering for a
 * while. One try (20 s); when it does not answer, the server counts as down for 3 minutes and every
 * lookup fails at once with a clear error, instead of each one hanging (that froze the app).
 */
const DOWN_FOR = 3 * 60_000;
const downSince: Record<'radarr' | 'sonarr', number> = { radarr: 0, sonarr: 0 };
export const metadataDown = (which: 'radarr' | 'sonarr') => Date.now() - downSince[which] < DOWN_FOR;
export const markMetadataDown = (which: 'radarr' | 'sonarr') => void (downSince[which] = Date.now());
const unavailable = () => Object.assign(new Error('metadata_unavailable'), { statusCode: 503 });

export async function lookup<T>(which: 'radarr' | 'sonarr', fn: () => Promise<T>): Promise<T> {
  if (metadataDown(which)) throw unavailable();
  try {
    const r = await fn();
    downSince[which] = 0;
    return r;
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) throw err;
    markMetadataDown(which);
    throw unavailable();
  }
}

/** Adds a movie to Radarr and starts searching for it. Idempotent: returns the existing movie if present. */
export async function addMovie(e: Engines, tmdbId: number, origin: Origin = 'owner'): Promise<ArrItem> {
  const existing = await e.radarr.get<ArrItem[]>(`/movie?tmdbId=${tmdbId}`);
  if (existing.length) return existing[0];
  const found = await lookup('radarr', () => e.radarr.get<ArrItem | ArrItem[]>(`/movie/lookup/tmdb?tmdbId=${tmdbId}`, 20_000));
  const movie = Array.isArray(found) ? found[0] : found;
  const profile = await profileId(e.radarr);
  const home = await homeOf(e.radarr, 'movie', origin);
  const claim = canaryClaim(tmdbId, home.root);
  try {
    const root = claim ? claim.root : home.root;
    const tags = claim ? [await tagId(e.radarr, claim.tag)] : home.tags;
    // The folder and the disk's tag in the same POST as the search: no grab comes before the tag.
    const added = await e.radarr.post<ArrItem>('/movie', {
      ...movie,
      qualityProfileId: profile,
      rootFolderPath: root,
      ...(tags.length ? { tags: [...new Set([...((movie.tags as number[] | undefined) ?? []), ...tags])] } : {}),
      monitored: true,
      minimumAvailability: 'released',
      addOptions: { searchForMovie: !claim },
    });
    if (typeof added.id === 'number') {
      if (claim) claim.added(added.id, String(added.title ?? movie.title), String(added.path ?? `${root}/${String(movie.folder ?? movie.title)}`));
      else home.settle?.(added.id);
    }
    return added;
  } catch (err) {
    claim?.dropped();
    if (alreadyAdded(err)) return (await e.radarr.get<ArrItem[]>(`/movie?tmdbId=${tmdbId}`))[0];
    throw err;
  }
}

/** Follows a show in Sonarr. `monitor` controls how much of the past is downloaded. */
export async function addShow(e: Engines, tvdbId: number, monitor: TvMonitor, origin: Origin = 'owner', o: { search?: boolean } = {}): Promise<ArrItem> {
  const all = await e.sonarr.get<ArrItem[]>('/series');
  const existing = all.find((s) => s.tvdbId === tvdbId);
  if (existing) return existing;
  const [series] = await lookup('sonarr', () => e.sonarr.get<ArrItem[]>(`/series/lookup?term=tvdb:${tvdbId}`, 20_000));
  if (!series) throw new Error('show_not_found');
  const profile = await profileId(e.sonarr);
  const home = await homeOf(e.sonarr, 'tv', origin);
  const added = await e.sonarr.post<ArrItem>('/series', {
    ...series,
    qualityProfileId: profile,
    rootFolderPath: home.root,
    ...(home.tags.length ? { tags: [...new Set([...((series.tags as number[] | undefined) ?? []), ...home.tags])] } : {}),
    monitored: true,
    seasonFolder: true,
    seriesType: 'standard',
    // `search: false`: the caller searches itself (packs first, engines/packsfirst.ts).
    addOptions: { monitor, searchForMissingEpisodes: monitor !== 'future' && o.search !== false, searchForCutoffUnmetEpisodes: false },
  });
  if (typeof added.id === 'number') home.settle?.(added.id);
  return added;
}

/** Is this show on the "with DVD" profile? */
export async function seriesDvd(c: ArrClient, qualityProfileId: unknown): Promise<boolean> {
  const profiles = await c.get<{ id: number; name: string }[]>('/qualityprofile');
  return profiles.find((x) => x.name === PROFILE_NAME_SD)?.id === qualityProfileId;
}

/**
 * Lets one show download DVD/SD quality (for shows never made in HD), or goes back to HD only. Turning it
 * on searches the show's missing episodes right away. Better releases still replace DVD ones later.
 */
export async function setSeriesDvd(e: Engines, seriesId: number, on: boolean, search = true): Promise<void> {
  const profiles = await e.sonarr.get<{ id: number; name: string }[]>('/qualityprofile');
  const target = profiles.find((x) => x.name === (on ? PROFILE_NAME_SD : PROFILE_NAME));
  if (!target) throw new Error('engines_not_configured');
  const series = await e.sonarr.get<Record<string, unknown>>(`/series/${seriesId}`);
  await e.sonarr.put(`/series/${seriesId}`, { ...series, qualityProfileId: target.id });
  if (on && search) await e.sonarr.post('/command', { name: 'SeriesSearch', seriesId }).catch(() => {});
}
