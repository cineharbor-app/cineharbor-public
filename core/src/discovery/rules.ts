import type { Rules } from '../settings.ts';

/** Machine-readable reasons; the UI translates them. */
export type Reason =
  | { code: 'genre_excluded'; genre: string; genreId: number }
  /** `language`: TMDB's code of the language the title was made in ("zh", "hi"). */
  | { code: 'language_excluded'; language: string }
  | { code: 'rating_below'; rating: number; min: number }
  | { code: 'votes_below'; votes: number; min: number }
  | { code: 'no_imdb_rating' }
  | { code: 'network_not_followed'; networks: string[] }
  | { code: 'not_released_digitally' }
  | { code: 'auto_disabled' };

export interface Evaluated {
  decision: 'download' | 'skip';
  reasons: Reason[];
}

interface Common {
  genres: { id: number; name: string }[];
  imdbRating: number | null;
  imdbVotes: number | null;
  /** TMDB's original language; optional so that a caller that knows none is judged as before. */
  originalLanguage?: string | null;
}

/** What a stored excluded language looks like: TMDB's lower-case two- or three-letter code. */
export const LANGUAGE_CODE = /^[a-z]{2,3}$/;

function ratingReasons(c: Common, minRating: number, minVotes: number): Reason[] {
  if (c.imdbRating == null) return [{ code: 'no_imdb_rating' }];
  const r: Reason[] = [];
  if (c.imdbRating < minRating) r.push({ code: 'rating_below', rating: c.imdbRating, min: minRating });
  if ((c.imdbVotes ?? 0) < minVotes) r.push({ code: 'votes_below', votes: c.imdbVotes ?? 0, min: minVotes });
  return r;
}

const genreReasons = (c: Common, excluded: number[]): Reason[] =>
  c.genres.filter((g) => excluded.includes(g.id)).map((g) => ({ code: 'genre_excluded', genre: g.name, genreId: g.id }));

// TMDB's "xx" means "no language" (a silent film, music): no language to judge by, like a missing one.
function languageReasons(c: Common, excluded: string[] | undefined): Reason[] {
  const lang = (c.originalLanguage ?? '').trim().toLowerCase();
  if (!lang || lang === 'xx' || !excluded?.includes(lang)) return [];
  return [{ code: 'language_excluded', language: lang }];
}

const decide = (reasons: Reason[]): Evaluated => ({ decision: reasons.length ? 'skip' : 'download', reasons });

export function evaluateMovie(m: Common & { homeReleaseDate: string | null }, rules: Rules['movies'], today: string): Evaluated {
  const reasons: Reason[] = [];
  if (!rules.enabled) reasons.push({ code: 'auto_disabled' });
  if (!m.homeReleaseDate || m.homeReleaseDate > today) reasons.push({ code: 'not_released_digitally' });
  reasons.push(...genreReasons(m, rules.excludedGenres), ...languageReasons(m, rules.excludedLanguages), ...ratingReasons(m, rules.minImdbRating, rules.minImdbVotes));
  return decide(reasons);
}

export function evaluateShow(s: Common & { networks: { id: number; name: string }[] }, rules: Rules['tv']): Evaluated {
  const reasons: Reason[] = [];
  if (!rules.enabled) reasons.push({ code: 'auto_disabled' });
  if (!s.networks.some((n) => rules.networks.includes(n.id))) reasons.push({ code: 'network_not_followed', networks: s.networks.map((n) => n.name) });
  reasons.push(...genreReasons(s, rules.excludedGenres), ...languageReasons(s, rules.excludedLanguages), ...ratingReasons(s, rules.minImdbRating, rules.minImdbVotes));
  return decide(reasons);
}
