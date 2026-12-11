// Search results on the Movies and TV pages: titles the library has, as GET /api/search answers them
// (core/src/routes/library.ts, searchCard): their status read from the library itself; "unknown" (no status
// on the poster) when that read failed; a title that is not in the library (offered to download); and one
// found only through TMDB whose library check failed (moviesByTmdb): "unknown" with no id, offered nothing.
// Network names (cards, a preview skipped for its networks) are isolated inside Hebrew.
import { GB, libraryItem, MOVIES, SHOWS } from '../fixtures/library.mjs';
import { poster } from '../fixtures/art.mjs';

/** A title the search found that is not in the library: no id, no file, the button to add it. */
const outside = (kind, x) => ({
  ...libraryItem(kind, { ...x, id: undefined }),
  id: null,
  imdbId: undefined,
  imdbUrl: null,
  inLibrary: false,
  downloaded: false,
  status: 'not_in_library',
  quality: null,
  sizeOnDisk: 0,
  poster: poster(x.title),
});
/**
 * A show's preview (GET /api/preview/tv/:tmdbId, routes/discovery.ts) that discovery skipped because it is on
 * networks the owner does not follow: names with punctuation of their own ("Canal+"), more than three of them.
 */
const skippedShow = {
  kind: 'tv',
  tmdbId: 700301,
  tvdbId: 800301,
  imdbId: 'tt9300301',
  title: 'Night Shift at the Port',
  titleHe: 'משמרת לילה בנמל',
  overview: 'Night Shift at the Port: an invented story for screenshots.',
  overviewHe: 'משמרת לילה בנמל: סיפור מומצא לצילומי מסך.',
  tagline: null,
  year: 2024,
  releaseDate: '2024-09-01',
  runtime: 50,
  seasons: 2,
  episodes: 16,
  status: 'Returning Series',
  genres: ['Drama'],
  networks: ['Canal+', 'HOT'],
  poster: poster('Night Shift at the Port'),
  backdrop: null,
  cast: [],
  trailer: null,
  candidate: {
    id: 301,
    kind: 'tv',
    tmdbId: 700301,
    imdbId: 'tt9300301',
    tvdbId: 800301,
    title: 'Night Shift at the Port',
    titleHe: 'משמרת לילה בנמל',
    year: 2024,
    overview: null,
    overviewHe: null,
    posterPath: null,
    backdropPath: null,
    poster: poster('Night Shift at the Port'),
    backdrop: null,
    imdbUrl: 'https://www.imdb.com/title/tt9300301/',
    genres: [{ id: 18, name: 'Drama' }],
    networks: [{ id: 285, name: 'Canal+' }, { id: 1, name: 'HOT' }, { id: 2, name: 'Arte' }, { id: 3, name: 'Disney+' }],
    originalLanguage: 'fr',
    releaseDate: '2024-09-01',
    popularity: 12,
    imdbRating: 7.9,
    imdbVotes: 5400,
    decision: 'skip',
    reasons: [{ code: 'network_not_followed', networks: ['Canal+', 'HOT', 'Arte', 'Disney+'] }],
    status: 'new',
    addedBy: null,
    error: null,
    firstSeen: '2026-11-01T10:00:00Z',
    updatedAt: '2026-11-01T10:00:00Z',
  },
};
const [salt, ferry] = MOVIES;
const [keepers, kibbutz] = SHOWS;

export default [
  {
    name: 'search/movies',
    description: 'Movie search results: one in the library with its file, one in the library whose read failed (no status), one not in the library, one whose library check failed (no link, no button)',
    route: '/movies?q=Salt',
    overrides: {
      '/api/search?kind=movie&q=Salt': [
        libraryItem('movie', salt, { quality: 'Bluray-1080p' }),
        libraryItem('movie', ferry, { downloaded: false, status: 'unknown', quality: null, sizeOnDisk: 0 }),
        outside('movie', { id: 0, tmdbId: 900099, title: 'Salt and Stone', titleHe: 'מלח ואבן', year: 2025, genres: ['Drama'], rating: 6.4 }),
        // Found only through TMDB, and the library's check failed: nobody knows whether it is there (no link, no button).
        { ...outside('movie', { id: 0, tmdbId: 900098, title: 'Salt Harbor', titleHe: 'נמל המלח', year: 2017, genres: ['Drama'], rating: 7.1 }), imdbRating: null, imdbVotes: null, status: 'unknown' },
      ],
    },
    steps: [{ waitFor: 'media.results' }],
  },
  {
    name: 'search/tv',
    description: 'TV search results: a show with every episode, a show with some episodes (how many of how many), one not in the library',
    route: '/tv?q=Keepers',
    overrides: {
      '/api/search?kind=tv&q=Keepers': [
        // A show's card has no quality (Core sets one only from a movie's file): the badge says "In the library".
        libraryItem('tv', keepers, { quality: null, episodes: { have: 30, total: 30 }, sizeOnDisk: 64 * GB }),
        libraryItem('tv', kibbutz, { downloaded: true, status: 'partial', quality: null, episodes: { have: 6, total: 20 }, sizeOnDisk: 12 * GB }),
        outside('tv', { id: 0, tvdbId: 800099, tmdbId: 700099, title: 'Keepers of the Bay', titleHe: 'שומרי המפרץ', year: 2025, network: 'Kan 11', genres: ['Drama'], rating: 7.0 }),
      ],
    },
    steps: [{ waitFor: 'media.results' }],
  },
  {
    name: 'search/preview-networks',
    description: 'A show\'s preview, skipped for its networks: network names with their own punctuation (Canal+, Disney+) and "+1 more" inside Hebrew',
    route: '/preview/tv/700301',
    overrides: { '/api/preview/tv/700301': skippedShow },
  },
];
