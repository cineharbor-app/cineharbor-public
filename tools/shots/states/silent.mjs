// "The download program is silent" (docs/STATE-MACHINES.md, "An engine that is silent"; Nov 15): the screens are
// drawn from what answered, the silent part is said in one quiet line, and no placeholder stays for ever.
// Each answer is as Core sends it: GET /api/activity with `sources.torrents` false and no speeds (routes/library.ts),
// the lists with the header `x-cineharbor-not-known`, a title's page with `notKnown`, GET /api/stack/status with
// `hostSilent` and `seenAt`, GET /api/health/summary with the header `x-cineharbor-not-known: health` (routes/stack.ts).
import { hang, reply } from '../mocks.mjs';
import { busyQueue, movieDetail, movieList, showDetail } from '../fixtures/library.mjs';
import { healthCalm } from '../fixtures/base.mjs';
import { playing } from './player.mjs';

/** Home's list as Core answers it while the download program is silent: the queues' cards, no speeds, no places in line. */
export const silentQueue = () => {
  const q = busyQueue();
  return { ...q, downloadSpeed: null, uploadSpeed: null, sources: { movies: true, tv: true, torrents: false }, items: q.items.map((i) => ({ ...i, speed: 0, seeds: null, position: null })) };
};
/**
 * Home's health with a part that got no answer: the VPN's lines are left out, and the header says a part is not
 * known (the route keeps it out of the list: a page of an older version would print the item's raw name).
 */
export const silentHealth = () => reply(200, healthCalm().filter((i) => !['vpn', 'port'].includes(i.id)), { 'x-cineharbor-not-known': 'health' });
/** A film with no file whose downloads' part is not known: nothing that starts a download may be offered. */
export const filmNotKnown = (now, id = 7) => ({ ...movieDetail(now, id), file: null, downloaded: false, status: 'wanted', queue: [], notKnown: ['downloads'] });
/** A list with what Core could not find out for it. */
export const listNotKnown = (list, what = 'downloads') => reply(200, list, { 'x-cineharbor-not-known': what });

/**
 * Home's health while the engines' host does not answer (system/hostsilent.ts, build() in system/health.ts): the
 * engines' line is the one warning, the VPN's lines are left out and said as "not known" by the header.
 */
export const hostSilentHealth = () =>
  reply(200, [{ id: 'engines', level: 'warn', params: { host: 'silent' } }, ...healthCalm().filter((i) => !['engines', 'vpn', 'port'].includes(i.id))], { 'x-cineharbor-not-known': 'health' });

/** Home's health after Core restarted the engines' host (stack/hostrestart.ts): one line by its `state`, with the time it began. */
export const hostRestartHealth = (state, level) => reply(200, [{ id: 'hostRestart', level, params: { state, at: '2026-11-18T08:20:00.000Z', ...(state === 'failed' || state === 'cap' ? { name: 'Docker Desktop' } : {}) } }, ...healthCalm()]);

/** Home on a Mac whose engines still run on OrbStack (core/src/system/health.ts `leaveItem`): its move to Docker Desktop. */
export const hostMoveHealth = (state, level, back) => reply(200, [{ id: 'hostMove', level, params: { state, ...(back ? { back: 1 } : {}), from: 'OrbStack', to: 'Docker Desktop' } }, ...healthCalm()]);

export default [
  {
    name: 'silent/home-host-move-install',
    description: 'Home on a Mac whose engines still run on OrbStack, with no Docker Desktop: "1 thing needs attention", the line says to install Docker Desktop and open it once, with a Fix link to Settings',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('install', 'warn') },
  },
  {
    name: 'silent/home-host-move-open',
    description: 'Home on a Mac still on OrbStack with Docker Desktop installed and never opened: the line asks to open it once and accept its terms',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('open', 'warn') },
  },
  {
    name: 'silent/home-host-move-back',
    description: 'Home after a move to Docker Desktop that went back to OrbStack: the line says CineHarbor tries again by itself, and how to help',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('waiting', 'warn', true) },
  },
  {
    name: 'silent/home-host-move-approve',
    description: 'Home on a Mac still on OrbStack where other things run in OrbStack too: the line says the move closes it and those things stop, with a "Move now" button and no Fix link',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('approve', 'warn') },
  },
  {
    name: 'silent/home-host-move-approved',
    description: 'The same after "Move now": Core took the approval, and the line says the engines move at a quiet moment',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('approve', 'warn'), 'POST /api/stack/host/move': reply(200, { ok: true, leaving: { state: 'due' } }) },
    steps: [{ click: 'health.hostMove.moveNow' }, { waitFor: 'health.hostMove.approved' }],
  },
  {
    name: 'silent/home-host-move-stopped',
    description: 'Home after two tries of the move that went back: a lasting warning that CineHarbor stopped trying, what to do on the Mac (open Docker Desktop, wait until it runs), and a "Try again" button',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('stopped', 'warn') },
  },
  {
    name: 'silent/home-host-move-stopped-not-answering',
    description: '"Try again" tapped while Docker Desktop does not answer: Core refused (409 not_answering), and the line under the button says to open it on the Mac and tap again',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('stopped', 'warn'), 'POST /api/stack/host/move': reply(409, { error: 'not_answering' }) },
    steps: [{ click: 'health.hostMove.tryAgain' }, { waitFor: 'health.hostMove.notAnswering' }],
  },
  {
    name: 'silent/home-host-move-held',
    description: 'Home while a failed move left the engines stopped (Docker Desktop could not be closed): the truth, not "went back", and what to do on the Mac (quit Docker Desktop, or restart the Mac)',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('held', 'warn') },
  },
  {
    name: 'silent/home-host-move-terms',
    description: 'Home on a Mac whose OrbStack is gone, while Docker Desktop (opened by CineHarbor) waits for its terms: on the Mac, open it and accept them',
    route: '/',
    overrides: { '/api/health/summary': hostMoveHealth('terms', 'warn') },
  },
  {
    name: 'silent/home-host-restarted',
    description: "Home after Core restarted the engines' host by itself: \"Everything works\" in green, and above it the one line \"The program that runs the downloads stopped answering, so CineHarbor restarted it at …. Downloads came back.\"",
    route: '/',
    overrides: { '/api/health/summary': hostRestartHealth('back', 'info') },
  },
  {
    name: 'silent/home-host-restart-failed',
    description: "Home after a restart of the engines' host that did not bring it back: \"1 thing needs attention\" in red, with the line that says what to do on the Mac (quit Docker Desktop and open it again), no Fix link",
    route: '/',
    overrides: { '/api/health/summary': hostRestartHealth('failed', 'error') },
  },
  {
    name: 'silent/home-host',
    description: "Home while the engines' host does not answer: the health card says \"1 thing needs attention\" in amber, with the one line \"The engines' host on the Mac is not answering…\" (no Fix link) and the quiet note under it; no warning of the VPN",
    route: '/',
    overrides: { '/api/activity': silentQueue(), '/api/health/summary': hostSilentHealth() },
  },
  {
    name: 'silent/home',
    description: 'Home while the download program is silent: the cards from the queues, no speeds, the one quiet line "Downloads are not known right now…", and the health card says a part got no answer (not "Everything works")',
    route: '/',
    overrides: { '/api/activity': silentQueue(), '/api/health/summary': silentHealth() },
  },
  {
    name: 'silent/home-slow',
    description: 'Home when its list gets no answer at all: after 8 seconds the grey cards give way to "CineHarbor is taking long to answer…"',
    route: '/',
    overrides: { '/api/activity': hang() },
    steps: [{ wait: 9000 }],
  },
  {
    name: 'silent/movies',
    description: 'The Movies list while the download program is silent: the whole list, and above it the one quiet line',
    route: '/movies',
    overrides: { '/api/library/movie': listNotKnown(movieList()) },
  },
  {
    name: 'silent/movies-from-before',
    description: "The Movies list while the films' engine is silent too: the list as it was last seen, said in its own line, and the downloads' line",
    route: '/movies',
    overrides: { '/api/library/movie': listNotKnown(movieList(), 'library,downloads') },
  },
  {
    name: 'silent/movies-slow',
    description: 'The Movies list with no answer at all: after 8 seconds the grey posters give way to words',
    route: '/movies',
    overrides: { '/api/library/movie': hang() },
    steps: [{ wait: 9000 }],
  },
  {
    name: 'silent/movie-page',
    description: "A film's page while the download program is silent: the page as known, with the one quiet line under its top",
    route: '/movies/7',
    overrides: ({ now }) => ({ '/api/movie/7': { ...movieDetail(now, 7), notKnown: ['downloads'] } }),
  },
  {
    name: 'silent/movie-page-no-file',
    description: 'A film with no file while its downloads are not known: "Unknown right now" in place of "Searching… / Search now", and no "Available versions" card (nothing that starts a download)',
    route: '/movies/7',
    overrides: ({ now }) => ({ '/api/movie/7': filmNotKnown(now, 7) }),
  },
  {
    name: 'silent/show-page',
    description: "A show's page while the download program is silent: the seasons as known, with the one quiet line",
    route: '/tv/42',
    overrides: ({ now }) => ({ '/api/show/42': { ...showDetail(now, 42), notKnown: ['downloads'] } }),
  },
  {
    name: 'silent/title-slow',
    description: 'A film\'s page with no answer at all: Back, and after 8 seconds "CineHarbor is taking long to answer…" in place of "Loading…"',
    route: '/movies/7',
    overrides: { '/api/movie/7': hang() },
    steps: [{ wait: 9000 }],
  },
  {
    name: 'silent/title-address-refused',
    description: "A film's page whose answer Core's address check refused (403 address_refused, system/hostguard.ts): the page says it was opened through an address the Mac does not know, and to use the usual one",
    route: '/movies/7',
    overrides: { '/api/movie/7': reply(403, { error: 'address_refused' }) },
  },
  {
    name: 'silent/engines-card',
    description: "Settings' engines card while the engines' host does not answer: what was last seen, under the line that says so",
    route: '/settings',
    focus: 'settings.engines',
    overrides: ({ now }) => ({
      '/api/stack/status': {
        phase: 'ready', message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: [], hostSilent: true, seenAt: new Date(now - 40e3).toISOString(),
        containers: ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'].map((service) => ({ service, state: 'running', health: service === 'gluetun' ? 'healthy' : '' })),
      },
      '/api/tvs/now': [playing(now)],
    }),
  },
  {
    name: 'silent/engines-card-nothing-seen',
    description: "Settings' engines card when the engines' host is silent and nothing was seen yet (Core's plain 503): words, never \"Loading…\"",
    route: '/settings',
    focus: 'settings.engines',
    overrides: { '/api/stack/status': reply(503, { error: 'engines_unavailable' }) },
  },
  {
    name: 'silent/mini-player',
    description: 'The mini player over Home while the download program is silent: the bar as usual (it does not wait on the engines)',
    route: '/',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/activity': silentQueue(), '/api/health/summary': silentHealth(), '/api/tvs/now': [playing(now)] }),
  },
];
