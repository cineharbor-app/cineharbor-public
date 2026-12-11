// The Movies list filtered by original language (web/src/pages/MediaPage.tsx, web/src/langfilter.ts). The films'
// rule in base.mjs leaves Mandarin and Cantonese out of automatic downloads; MORE_MOVIES has made-up films in both,
// one more in English and one whose language is not known. The choice is made in the select, as the owner does.
import { mixedMovieList, movieList } from '../fixtures/library.mjs';
import { reply } from '../mocks.mjs';

export default [
  {
    name: 'lists/lang-rule',
    description: 'The Movies list showing only the films in the languages not downloaded automatically (Mandarin and Cantonese): the line "Showing 5 of 11", and each card says its language',
    route: '/movies',
    overrides: { '/api/library/movie': mixedMovieList() },
    steps: [{ pick: 'rule' }],
  },
  {
    name: 'lists/lang-one',
    description: 'The Movies list with one language chosen (Cantonese): only its films, the line "Showing 2 of 11", the cards as without a filter',
    route: '/movies',
    overrides: { '/api/library/movie': mixedMovieList() },
    steps: [{ pick: 'lang:cn' }],
  },
  {
    name: 'lists/lang-rule-empty',
    description: 'The languages not downloaded automatically chosen when no film in them is left in the library: the empty box says the clean-up is done, with "Show all"',
    route: '/movies',
    overrides: { '/api/library/movie': movieList() },
    steps: [{ pick: 'rule' }],
  },
  {
    name: 'lists/tv-not-right',
    description: 'The TV Shows list with one show whose episode check found something not right: a small amber "Something not right" on its card',
    route: '/tv',
    overrides: { '/api/episode-check/marks': { ids: [42] } },
    steps: [{ waitFor: 'epcheck.mark' }],
  },
  {
    name: 'lists/movies-library-disk-away',
    description: 'The Movies list while the engines are stopped because the library disk is not connected: one line names the disk, says downloads are stopped until it is back and nothing was deleted',
    route: '/movies',
    // As Core answers a page while the start waits for a missing library disk (server.ts, the error handler).
    overrides: { '/api/library/movie': reply(503, { error: 'engines_unavailable', disk: 'library_disk_missing', name: 'Alder Media' }), '/api/vpn/status': { enabled: true, connected: false } },
  },
];
