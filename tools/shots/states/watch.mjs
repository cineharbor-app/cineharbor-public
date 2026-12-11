// The one watch button of a title and its sheet "Where to watch?" (web/src/components/WatchButton.tsx): on a film's
// page, on an episode row, on a "Recently watched" card; the "⋯" of an episode row; a title that plays now.
// Made-up TV and Apple TV names only (the base's, and fixtures/base.mjs APPLE_TV).
import { MOVIES, SHOWS } from '../fixtures/library.mjs';
import { APPLE_TV, APPLE_TV_2, airView, appleTvs, castView, history } from '../fixtures/base.mjs';
import { playing } from './player.mjs';
import { reply } from '../mocks.mjs';

const MIN = 60e3;
const FILM = MOVIES[0];
const SHOW = SHOWS[0];
/** Two paired Apple TVs, one said awake a minute ago and one asleep (GET /api/appletvs). */
const boxes = (now) =>
  appleTvs(now, [
    APPLE_TV({ paired: true, pairedAt: now - 5 * 86400e3, power: { at: now - MIN, state: 'awake' } }),
    APPLE_TV_2({ paired: true, pairedAt: now - 5 * 86400e3, power: { at: now - MIN, state: 'asleep' } }),
  ]);
const filmAt = { known: true, movie: { offsetMs: 41 * MIN + 15e3, durationMs: 118 * MIN } };
const episodeAt = { known: true, episodes: [{ season: 3, episode: 4, offsetMs: 21 * MIN + 12e3, durationMs: 52 * MIN }] };

/** The first box set up to play directly (AirPlay), the second not (GET /api/airplay). */
const air = (o = {}) => ({ boxes: { [APPLE_TV().id]: airView({ paired: 'pin', ...o }), [APPLE_TV_2().id]: airView({ name: 'Study Apple TV' }) } });

/**
 * A play sent to a TV from Recently watched (POST /api/tvs/play, core/src/routes/tv.ts): answered with its Undo, and the
 * Undo's answers (POST /api/play/undo, GET /api/play/undo/:id, core/src/tv/undo.ts).
 */
const UNDO_ID = '0123456789abcdef';
const undoPlay = (more = {}) => ({ now }) => ({
  '/api/plex/history': history(now),
  'POST /api/tvs/play': { ok: true, name: 'Living room TV', woke: false, undo: { id: UNDO_ID, ms: 10_000 } },
  ...more,
});
const tapTv = [{ click: 'watch.continueFrom' }, { wait: 700 }, { clickText: 'Living room TV', in: '[role="dialog"]' }, { wait: 800 }];

export default [
  {
    name: 'watch/undo-bar',
    description: 'A TV tapped in the sheet of Recently watched: the play starts at once, and for 10 seconds the bar "Playing on <TV> · Undo" (the TV\'s name kept apart in Hebrew)',
    route: '/watched',
    fullPage: false,
    overrides: undoPlay(),
    steps: tapTv,
  },
  {
    name: 'watch/undo-done',
    description: 'Undo tapped: the play stopped, the TV turned off again (it was off before the tap), Plex\'s place put back; said for 8 seconds',
    route: '/watched',
    fullPage: false,
    overrides: undoPlay({ 'POST /api/play/undo': { ok: true, phase: 'undoing' }, [`/api/play/undo/${UNDO_ID}`]: { phase: 'done', end: { stopped: 'yes', off: 'yes', plex: 'put_back' } } }),
    steps: [...tapTv, { click: 'undo.undo' }, { wait: 2800 }],
  },
  {
    name: 'watch/undo-not-back',
    description: 'Undo tapped where Plex\'s place could not be read before the tap: stopped, turned off, and said that the place was not put back',
    route: '/watched',
    fullPage: false,
    overrides: undoPlay({ 'POST /api/play/undo': { ok: true, phase: 'undoing' }, [`/api/play/undo/${UNDO_ID}`]: { phase: 'done', end: { stopped: 'yes', off: 'yes', plex: 'not_known' } } }),
    steps: [...tapTv, { click: 'undo.undo' }, { wait: 2800 }],
  },
  {
    name: 'watch/undo-late',
    description: 'Undo that reached the Mac after its 10 seconds: refused politely, with what to do instead',
    route: '/watched',
    fullPage: false,
    overrides: undoPlay({ 'POST /api/play/undo': reply(409, { ok: false, error: 'too_late' }) }),
    steps: [...tapTv, { click: 'undo.undo' }, { wait: 600 }],
  },
  {
    name: 'watch/film-button',
    description: 'A film Plex has a position for: one button, "Continue from 41:15", where the row of buttons per TV was',
    route: `/movies/${FILM.id}`,
    overrides: { '/api/plex/positions': filmAt },
  },
  {
    name: 'watch/film-sheet',
    description: 'The sheet "Where to watch?" of that film: the switch "From 41:15 / From the start", Plex on this device, each TV (one asleep) and each Apple TV (awake, asleep)',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/positions': filmAt, '/api/appletvs': boxes(now) }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }],
  },
  {
    name: 'watch/film-sheet-start',
    description: 'The same sheet with "From the start" chosen: Plex on this device and the Apple TVs say Plex asks there',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/positions': filmAt, '/api/appletvs': boxes(now) }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'watch.fromStart' }, { wait: 300 }],
  },
  {
    name: 'watch/film-playing',
    description: 'A film that plays now on a TV: its button says so and opens that TV’s controls',
    route: `/movies/${FILM.id}`,
    overrides: ({ now }) => ({ '/api/tvs/now': [{ ...playing(now), ratingKey: '6001', kind: 'movie', title: FILM.title, episode: null, hasNext: false, hasPrev: false, href: `/movies/${FILM.id}` }] }),
  },
  {
    name: 'watch/episodes',
    description: 'A season’s episode rows: number, name, quality, one watch button ("Continue from" where Plex has a position) and "⋯"; two lines at most',
    route: `/tv/${SHOW.id}?season=3&episode=4`,
    fullPage: false,
    overrides: { '/api/plex/positions': episodeAt },
  },
  {
    name: 'watch/episode-sheet',
    description: 'The sheet of an episode with a position, opened from its row',
    route: `/tv/${SHOW.id}?season=3&episode=4`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/positions': episodeAt, '/api/appletvs': boxes(now) }),
    steps: [{ click: 'watch.continueFrom', in: '#ep-3-4' }, { wait: 700 }],
  },
  {
    name: 'watch/episode-more',
    description: 'The "⋯" of an episode row: its subtitles and its available versions',
    route: `/tv/${SHOW.id}?season=3&episode=4`,
    fullPage: false,
    steps: [{ clickText: '⋯', in: '#ep-3-4' }, { wait: 700 }],
  },
  {
    name: 'watch/recent-sheet',
    description: 'Recently watched: one watch button per card ("Continue from" where Plex has a position); the sheet of the first card',
    route: '/watched',
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/history': history(now), '/api/appletvs': boxes(now) }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }],
  },
  {
    name: 'watch/recent-playing',
    description: 'Recently watched with one card playing now on a TV: "Playing now on <TV> — remote"; the others one watch button each',
    route: '/watched',
    overrides: ({ now }) => ({ '/api/plex/history': history(now).map((w, i) => (i === 0 ? { ...w, playingOn: 'Living room TV' } : w)), '/api/tvs/now': [playing(now)] }),
  },
  {
    name: 'watch/recent-devices',
    description: 'Recently watched with each card\'s device by the name CineHarbor knows (a TV by its own name, a Google Cast and an AirPlay play by the device, the phone by its own); a film watched to the end offers "Watch", one at 41% "Continue from"',
    route: '/watched',
    overrides: ({ now }) => {
      const [first, finished, , last] = history(now);
      return {
        '/api/plex/history': [
          { ...first, device: 'Den TV', progress: 41, offsetMs: 20 * 60e3 + 30e3 },
          { ...finished, device: 'Kitchen TV · Google Cast' },
          { ...last, device: 'Study Apple TV · AirPlay', progress: 100, finished: true, offsetMs: null },
          { ...history(now)[2], device: 'Phone' },
        ],
      };
    },
  },
  {
    name: 'watch/film-sheet-airplay',
    description: 'The sheet of a film with one Apple TV set up to play directly: its row "Play on Den Apple TV directly" (no Plex on the box, Hebrew subtitles drawn in) under the Apple TVs\' Plex rows',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/positions': filmAt, '/api/appletvs': boxes(now), '/api/airplay': air() }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }],
  },
  {
    name: 'watch/film-airplay-playing',
    description: 'After "Play on Den Apple TV directly": the line under the button follows it, "Playing directly on Den Apple TV: 41:20 of 1:58:00", with Stop',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/appletvs': boxes(now),
      '/api/airplay': air({ phase: 'playing', since: now - 30e3, how: 'direct', positionSec: 41 * 60 + 20, durationSec: 118 * 60 }),
      [`POST /api/airplay/${APPLE_TV().id}/play`]: { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'air.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-airplay-failed',
    description: 'A play directly that the Apple TV took but never started: the line says so and what to try instead',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/appletvs': boxes(now),
      '/api/airplay': air({ last: { at: now + 5e3, end: 'never_started' } }),
      [`POST /api/airplay/${APPLE_TV().id}/play`]: { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'air.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-airplay-never-asked',
    description: 'A play directly the Apple TV took but never asked the Mac for, with the Mac\'s firewall on and keeping CineHarbor out: the line says so and where on the Mac to allow it',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/appletvs': boxes(now),
      '/api/airplay': air({ last: { at: now + 5e3, end: 'box_never_asked', why: 'firewall_blocks' } }),
      [`POST /api/airplay/${APPLE_TV().id}/play`]: { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'air.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-sheet-all',
    description: 'The sheet with every kind of place: this phone or computer, the LG TVs, the Apple TVs (Plex and directly) and a TV with Google Cast, each under its small heading, each row saying its kind and the way it plays',
    route: `/movies/${FILM.id}`,
    fullPage: true,
    overrides: ({ now }) => ({ '/api/plex/positions': filmAt, '/api/appletvs': boxes(now), '/api/airplay': air(), '/api/cast': { devices: { c0ffee012345: castView() } } }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 900 }],
  },
  // Google Cast (web/src/components/Cast.tsx): a TV with Google Cast at home (GET /api/cast, core/src/routes/cast.ts).
  {
    name: 'watch/film-sheet-cast',
    description: 'The sheet of a film with a TV with Google Cast at home: its row "Play on Made-Up Den TV (Google Cast)" (Google\u2019s own player, Hebrew subtitles when there is a file), below the TVs',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: { '/api/plex/positions': filmAt, '/api/cast': { devices: { c0ffee012345: castView() } } },
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }],
  },
  {
    name: 'watch/film-cast-playing',
    description: 'After "Play on Made-Up Den TV (Google Cast)": the line under the button follows it, "Playing on Made-Up Den TV: 41:20 of 1:58:00", with Stop',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/cast': { devices: { c0ffee012345: castView({ phase: 'playing', since: now - 30e3, how: 'direct', positionSec: 41 * 60 + 20, durationSec: 118 * 60 }) } },
      'POST /api/cast/c0ffee012345/play': { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'cast.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-cast-fixing-subs',
    description: 'After "Play on Made-Up Den TV (Google Cast)" for a film whose chosen subtitle file in Plex is gone: the line says "Fixing this film\'s subtitles in Plex, then it starts" while Plex reads the title again (30 s at most)',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/cast': { devices: { c0ffee012345: castView({ phase: 'connecting', since: now - 3e3, subtitles: 'fixing' }) } },
      'POST /api/cast/c0ffee012345/play': { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'cast.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-airplay-no-subs',
    description: 'A play directly whose subtitles Plex did not fix within 30 s: it plays with none this time, and the line says so and that the subtitle language comes back by itself',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/appletvs': boxes(now),
      '/api/airplay': air({ phase: 'playing', since: now - 30e3, how: 'hls', positionSec: 2 * 60, durationSec: 118 * 60, subtitles: 'off' }),
      [`POST /api/airplay/${APPLE_TV().id}/play`]: { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'air.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-cast-failed',
    description: 'A play by Google Cast that the TV refused: the line says so and what to try instead',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/cast': { devices: { c0ffee012345: castView({ last: { at: now + 5e3, end: 'device_refused' } }) } },
      'POST /api/cast/c0ffee012345/play': { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'cast.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-cast-tablet-failed',
    description: "A play by Google Cast to a tablet that could not play it (backlog item 9): the line names the tablet, not \"the TV\", and says what to try instead",
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/cast': { devices: { c0ffee012345: castView({ name: 'Kitchen Tablet', model: 'Pixel Tablet', form: 'tablet', last: { at: now + 5e3, end: 'device_error' } }) } },
      'POST /api/cast/c0ffee012345/play': { ok: true, since: now },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'cast.row' }, { wait: 3800 }],
  },
  {
    name: 'watch/film-path-line',
    description: 'A play on an Apple TV whose path to the screen goes through a switcher set by hand: under the watch button, "On the way to the screen: the TV was turned on · its input was chosen · set the switcher to port 3"',
    route: `/movies/${FILM.id}`,
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/plex/positions': filmAt,
      '/api/appletvs': boxes(now),
      '/api/airplay': air({ phase: 'playing', since: now - 30e3, how: 'direct', positionSec: 41 * 60 + 20, durationSec: 118 * 60 }),
      [`POST /api/airplay/${APPLE_TV().id}/play`]: { ok: true, since: now },
      [`/api/screen/walk/atv-${APPLE_TV().id}`]: { path: true, walk: { at: now + 1000, ms: 9000, port: 3, steps: [{ step: 'tv', end: 'woken' }, { step: 'input', end: 'switched' }, { step: 'switcher', end: 'manual' }] } },
    }),
    steps: [{ click: 'watch.continueFrom' }, { wait: 700 }, { click: 'air.row' }, { wait: 3800 }],
  },
];
