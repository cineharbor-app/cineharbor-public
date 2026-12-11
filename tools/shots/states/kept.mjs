// "The hiccup" (docs/STATE-MACHINES.md, "A page's last good answer"; Nov 18): a page is drawn at once from what Core
// knew a moment ago, with one small quiet line, while Core asks the engines again. Each answer is as Core sends it
// (core/src/engines/kept.ts, `marked`): an object with `stale`, `asOf` and, once asking again failed,
// `updateFailed`; a list with the same in its headers (`x-cineharbor-stale`, `x-cineharbor-as-of`,
// `x-cineharbor-update-failed`). A title's page from memory also says `notKnown: ['downloads']`.
import { reply } from '../mocks.mjs';
import { busyQueue, movieDetail, movieList, showDetail } from '../fixtures/library.mjs';
import { history } from '../fixtures/base.mjs';

/** The marks of an answer from memory known since `ago` ms; `failed`: asking again failed. */
export const staleMarks = (now, ago = 40e3, failed = false) => ({ stale: true, asOf: new Date(now - ago).toISOString(), ...(failed ? { updateFailed: true } : {}) });
/** The same marks as the headers of a list. */
export const staleHeaders = (now, ago = 40e3, failed = false) => ({
  'x-cineharbor-stale': '1',
  'x-cineharbor-as-of': new Date(now - ago).toISOString(),
  ...(failed ? { 'x-cineharbor-update-failed': '1' } : {}),
});
/** The marks of an answer known before CineHarbor restarted (kept on disk, core/src/engines/keptdisk.ts). */
export const restartedMarks = (now, ago = 20 * 60e3, failed = false) => ({ ...staleMarks(now, ago, failed), restarted: true });
/** The same marks as the headers of a list. */
export const restartedHeaders = (now, ago = 20 * 60e3, failed = false) => ({ ...staleHeaders(now, ago, failed), 'x-cineharbor-restarted': '1' });
/** Home's list from memory. */
export const keptQueue = (now, failed = false) => ({ ...busyQueue(), ...staleMarks(now, 40e3, failed) });
/** A list from memory. */
export const keptList = (now, list, failed = false) => reply(200, list, staleHeaders(now, 40e3, failed));
/** A title's page from memory (Core adds the downloads' part to `notKnown`). */
const keptTitle = (page, now, failed = false) => ({ ...page, notKnown: ['downloads'], ...staleMarks(now, 40e3, failed) });

export default [
  {
    name: 'kept/home',
    description: 'Home drawn at once from what was known a moment ago: the downloads as before, and "Updating…" small beside "Downloading" (no card moves for it)',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': keptQueue(now) }),
  },
  {
    name: 'kept/home-failed',
    description: 'Home after asking again failed: the same downloads, and "Could not update — showing what was known at HH:MM" beside "Downloading"',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': keptQueue(now, true) }),
  },
  {
    name: 'kept/movies',
    description: 'The Movies list from memory: the whole list, "Updating…" small beside the heading',
    route: '/movies',
    overrides: ({ now }) => ({ '/api/library/movie': keptList(now, movieList()) }),
  },
  {
    name: 'kept/movie-page',
    description: "A film's page from memory: \"Updating…\" across from Back, above the title; nothing that starts a download, and no second line about downloads",
    route: '/movies/7',
    overrides: ({ now }) => ({ '/api/movie/7': keptTitle(movieDetail(now, 7), now) }),
  },
  {
    name: 'kept/show-page',
    description: "A show's page after asking again failed: \"Could not update — showing what was known at HH:MM\" across from Back",
    route: '/tv/42',
    overrides: ({ now }) => ({ '/api/show/42': keptTitle(showDetail(now, 42), now, true) }),
  },
  {
    name: 'kept/watched',
    description: 'Recently watched from memory: the list, "Updating…" beside the heading',
    route: '/watched',
    overrides: ({ now }) => ({ '/api/plex/history': keptList(now, history(now)) }),
  },
  {
    name: 'kept/home-restarted',
    description: 'Home right after CineHarbor restarted, from what was known before it: the downloads, and "From before the restart (HH:MM) — updating…" beside "Downloading"',
    route: '/',
    overrides: ({ now }) => ({ '/api/activity': { ...busyQueue(), ...restartedMarks(now) } }),
  },
  {
    name: 'kept/movies-restarted',
    description: 'The Movies list right after CineHarbor restarted, from before it, with the time it was known beside the heading',
    route: '/movies',
    overrides: ({ now }) => ({ '/api/library/movie': reply(200, movieList(), restartedHeaders(now)) }),
  },
  {
    name: 'kept/watched-restarted-failed',
    description: 'Recently watched after CineHarbor restarted and asking Plex again failed: "Could not update — showing what was known before the restart (HH:MM)"',
    route: '/watched',
    overrides: ({ now }) => ({ '/api/plex/history': reply(200, history(now), restartedHeaders(now, 20 * 60e3, true)) }),
  },
  {
    name: 'kept/engines-card',
    description: "Settings' engines card from memory: \"All engines are running\" and \"Updating…\" under it",
    route: '/settings',
    focus: 'settings.engines',
    overrides: ({ now }) => ({
      '/api/stack/status': {
        phase: 'ready', message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: [], ...staleMarks(now),
        containers: ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'].map((service) => ({ service, state: 'running', health: service === 'gluetun' ? 'healthy' : '' })),
      },
    }),
  },
];
