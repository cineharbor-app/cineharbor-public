import { http } from '../engines/http.ts';

export const TMDB_IMAGE = 'https://image.tmdb.org/t/p';
/** Overridable for tests. */
const TMDB_API = process.env.CINEHARBOR_TMDB_URL ?? 'https://api.themoviedb.org/3';

interface Translation {
  iso_639_1: string;
  data: { title?: string; name?: string; overview?: string };
}

export interface TmdbMovie {
  id: number;
  title: string;
  original_language: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  release_date: string;
  popularity: number;
  genres: { id: number; name: string }[];
  external_ids?: { imdb_id: string | null };
  release_dates?: { results: { iso_3166_1: string; release_dates: { type: number; release_date: string }[] }[] };
  translations?: { translations: Translation[] };
}

export interface TmdbShow {
  id: number;
  name: string;
  original_language: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  first_air_date: string;
  popularity: number;
  genres: { id: number; name: string }[];
  networks: { id: number; name: string }[];
  external_ids?: { imdb_id: string | null; tvdb_id: number | null };
  translations?: { translations: Translation[] };
}

/**
 * TMDB v3 client. Accepts either a v3 "API Key" or a v4 "API Read Access Token" (starts with "eyJ").
 */
export class TmdbClient {
  constructor(private key: string) {}

  private get<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
    const isToken = this.key.startsWith('eyJ');
    const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])), ...(isToken ? {} : { api_key: this.key }) });
    return http<T>(`${TMDB_API}${path}?${q}`, { headers: isToken ? { Authorization: `Bearer ${this.key}` } : {} });
  }

  /** Name search; matches original and translated names too (e.g. "Kupa Rashit" → "Checkout"). */
  async searchTv(query: string, language = 'en-US') {
    const r = await this.get<{ results: { id: number; name: string; original_name: string }[] }>('/search/tv', { query, language });
    return r.results;
  }

  /** Movie name search; matches original and translated names too. */
  async searchMovie(query: string, language = 'en-US') {
    const r = await this.get<{ results: { id: number; title: string; original_title: string; popularity?: number; release_date?: string; overview?: string; poster_path?: string | null; backdrop_path?: string | null }[] }>('/search/movie', { query, language });
    return r.results;
  }

  /** The TMDB show for a TVDB id (search results without a TMDB id), or null. */
  async tvByTvdb(tvdbId: number): Promise<number | null> {
    const r = await this.get<{ tv_results: { id: number }[] }>(`/find/${tvdbId}`, { external_source: 'tvdb_id' });
    return r.tv_results[0]?.id ?? null;
  }

  tvExternalIds(id: number) {
    return this.get<{ tvdb_id: number | null; imdb_id: string | null }>(`/tv/${id}/external_ids`);
  }

  /** Cheap call used to validate a key. */
  configuration() {
    return this.get<{ images: unknown }>('/configuration');
  }

  async discover<T extends { id: number }>(kind: 'movie' | 'tv', params: Record<string, string | number>, maxPages: number): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.get<{ results: T[]; total_pages: number }>(`/discover/${kind}`, { ...params, page });
      out.push(...res.results);
      if (page >= res.total_pages) break;
    }
    return out;
  }

  translations(kind: 'movie' | 'tv', id: number) {
    return this.get<{ translations: Translation[] }>(`/${kind}/${id}/translations`);
  }

  /** Everything a preview page shows: details, cast, trailers, ids, Hebrew text. */
  details(kind: 'movie' | 'tv', id: number) {
    return this.get<Record<string, unknown>>(`/${kind}/${id}`, { append_to_response: 'credits,videos,external_ids,translations' });
  }

  movie(id: number) {
    return this.get<TmdbMovie>(`/movie/${id}`, { append_to_response: 'external_ids,release_dates,translations' });
  }

  show(id: number) {
    return this.get<TmdbShow>(`/tv/${id}`, { append_to_response: 'external_ids,translations' });
  }
}

export function hebrew(t?: { translations: Translation[] }) {
  const he = t?.translations.find((x) => x.iso_639_1 === 'he')?.data;
  return { title: he?.title || he?.name || null, overview: he?.overview || null };
}

/** Earliest digital (4) or physical (5) release date in any country, if any. */
export function homeReleaseDate(m: TmdbMovie): string | null {
  const dates = (m.release_dates?.results ?? [])
    .flatMap((c) => c.release_dates)
    .filter((d) => d.type === 4 || d.type === 5)
    .map((d) => d.release_date.slice(0, 10))
    .sort();
  return dates[0] ?? null;
}
