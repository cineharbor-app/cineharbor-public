// A movie's and a show's page: the versions list open, the subtitles dialog while subtitles are paused.
import { drop, reply } from '../mocks.mjs';
import { movieDetail, releases, seasonAsideFixture, seasonCountFixture, seasonPlaceFixture, showDetail } from '../fixtures/library.mjs';
import { poster } from '../fixtures/art.mjs';
import { copy } from './home.mjs';
import { disks, mainDisk, viewing, watching, TVS_AV1, playCheckAv1, APPLE_TV, appleTvs } from '../fixtures/base.mjs';

/**
 * A film's preview (GET /api/preview/movie/:tmdbId, routes/discovery.ts) that is not in the library: TMDB's details,
 * with `networks` the film's companies (as the route reads them) and the same names in `facts`.
 */
const previewFilm = {
  kind: 'movie',
  tmdbId: 900301,
  tvdbId: null,
  imdbId: 'tt9900301',
  title: 'The Glass Orchard',
  titleHe: 'מטע הזכוכית',
  overview: 'The Glass Orchard: an invented story for screenshots.',
  overviewHe: 'מטע הזכוכית: סיפור מומצא לצילומי מסך.',
  tagline: null,
  year: 2024,
  releaseDate: '2024-05-02',
  runtime: 104,
  seasons: null,
  episodes: null,
  status: 'Released',
  genres: ['Drama'],
  networks: ['Lantern Bay Pictures', 'Northfold Films'],
  poster: poster('The Glass Orchard'),
  backdrop: null,
  cast: [],
  trailer: null,
  candidate: null,
  facts: { countries: ['FR', 'BE'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures', 'Northfold Films'], networks: [] },
};

/** A subtitle site as GET /api/subtitles/sites answers it (engines/subsites.ts): asked, or resting with an exact end. */
const ok = (id, name) => ({ id, name, state: 'ok' });
const rest = (id, name, why, until) => ({ id, name, state: 'resting', why, ...(until ? { until: new Date(until).toISOString() } : {}) });
/** Tomorrow at an hour of the screen's clock. */
const tomorrowAt = (now, h, m) => {
  const d = new Date(now + 24 * 3600e3);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};

export default [

  // The line under the year: where it was made, its original language, who made it (web/src/facts.ts).
  // "Play on the Apple TV" (A1 to A5): a paired box beside the TV buttons, and how a play there ended.
  ...[
    ['movie/appletv-buttons', null, "A film's page with a button for a paired Apple TV (its name and an Apple TV mark) beside the TV buttons"],
    ['movie/appletv-playing', 'playing', 'The film was played on the Apple TV and Core saw it playing in Plex: said in green, and the player at the bottom takes over'],
    ['movie/appletv-other-item', 'other_item', 'Plex on the Apple TV started another title than this one (seen in its sessions): said so, with the Remote button to stop it; CineHarbor sends no key itself'],
    ['movie/appletv-plex-open', 'plex_open_choose', 'Plex was opened and the link sent, but nothing plays on the box: the line says to choose the film with the remote, with the Remote button right there'],
  ].map(([name, ends, description]) => ({
    name,
    description,
    route: '/movies/7',
    overrides: () => {
      const core = { acting: null, act: null };
      return {
        '/api/appletvs': () => appleTvs(Date.now(), [APPLE_TV({ paired: true, pairedAt: Date.now() - 5 * 86400e3, check: { at: Date.now() - 3600e3, result: 'good' }, acting: core.acting, act: core.act })]),
        ...(ends
          ? {
              [`POST /api/appletvs/${APPLE_TV().id}/play`]: () => {
                const since = Date.now();
                core.acting = 'play';
                setTimeout(() => ((core.acting = null), (core.act = { at: since, what: 'play', code: ends, after: 'awake' })), 300);
                return { ok: true, since };
              },
            }
          : {}),
      };
    },
    ...(ends ? { steps: [{ clickText: 'Den Apple TV' }, { wait: 2600 }] } : {}),
  })),
  {
    name: 'movie/facts-long',
    description: "A film's page with three countries and three long company names: the line under the year wraps, is not cut, and keeps its order in Hebrew",
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/movie/7': movieDetail(now, 7, { facts: { countries: ['FR', 'BE', 'LU'], originalLanguage: 'fr', companies: ['Lantern Bay Pictures International', 'Northfold Films+', 'Small Harbour Studio & Partners'], networks: [] } }),
    }),
  },
  {
    name: 'movie/facts-from-engine',
    description: "A film's page when TMDB did not answer: the engine's studio and its language (by the code of the engine's name for it), no country",
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/movie/7': movieDetail(now, 7, { facts: { countries: [], originalLanguage: 'fr', companies: ['Lantern Bay Pictures'], networks: [] } }),
    }),
  },
  {
    name: 'movie/no-facts',
    description: "A film's page with nothing known of where it was made (or from a Core before the line): no line under the year",
    route: '/movies/7',
    overrides: ({ now }) => ({ '/api/movie/7': movieDetail(now, 7, { facts: undefined }) }),
  },
  {
    name: 'show/facts',
    description: "A show's page: its country, its original language and its network (the network said once, in the line under the year)",
    route: '/tv/42',
    overrides: {},
  },
  {
    name: 'show/facts-no-network',
    description: "A show's page whose TMDB answer names no network: its companies with the film's words; the engine's network stays in the first line",
    route: '/tv/42',
    overrides: ({ now }) => ({ '/api/show/42': showDetail(now, 42, { facts: { countries: ['DK'], originalLanguage: 'da', companies: ['Blue Kite Studio', 'Pale Birch Productions'], networks: [] } }) }),
  },
  {
    name: 'preview/facts',
    description: "A film's preview (not in the library): where it was made, its language and its companies, said once (no longer in the first line)",
    route: '/preview/movie/900301',
    overrides: { '/api/preview/movie/900301': previewFilm },
  },
  // "Put each file in its own episode" from the show's page (core/src/engines/placeseason.ts): season 3 is named by the
  // check of shifted seasons; the sheet moves the library's own files on their disk.
  ...(() => {
    const run = (o) => ({ season: 3, at: Date.now() - 10 * 60e3, files: 3, placed: 0, putBack: 0, held: 0, why: null, ...o });
    const shifted = (runs = [], flagged = true) => ({ '/api/show/42/shifted': { seasons: flagged ? [{ season: 3, other: 3, noTitle: 1 }] : [], unknown: false, runs } });
    return [
      { name: 'show/season-check-any', description: 'A season the check does not name (it could not tell): no amber line, only the small link "Check where each file belongs" at the top of the open season', route: '/tv/42', overrides: shifted([], false), steps: [{ waitFor: 'place.season.check' }] },
      {
        name: 'show/season-check-any-sheet',
        description: "Its sheet, the owner's season: a pack whose names carry no titles, read by its own count; each file says what it holds by its place in that download; the joined first story fills both its parts and the last file the empty last episode",
        route: '/tv/42',
        overrides: { ...shifted([], false), '/api/show/42/place': seasonCountFixture() },
        steps: [{ click: 'place.season.check' }, { waitFor: 'place.season.toldByCount' }],
      },
      {
        name: 'show/season-place-partly',
        description: 'A download\'s files were put in their own episodes and one did not come in: the season says "12 of 13 files are in their own episodes. Not added (1):", the file\'s name (left to right), and to tap the link below to try again',
        route: '/tv/42',
        overrides: { '/api/show/42/shifted': { seasons: [], unknown: false, runs: [], partly: [{ season: 3, placed: 12, of: 13, names: ['Harbor.Lights.S03E11.iNTERNAL.MULTi.480p.WEB.x264-GRP.mkv'] }] } },
        steps: [{ waitFor: 'place.season.check' }],
      },
      { name: 'show/season-shifted', description: 'Season 3 is named by the check of shifted seasons: an amber line and the small "Put each file in its own episode" at the top of the open season', route: '/tv/42', overrides: shifted(), steps: [{ waitFor: 'place.season.flagged' }] },
      {
        name: 'show/season-shifted-sheet',
        description: "Its sheet with the library's own files: a chain of three, each with the name that tells what it holds and the episode its file moves on to; the last one fills an empty place; one with no title stays; one held back because the file in its target stays",
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': seasonPlaceFixture() },
        steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.intro' }],
      },
      {
        name: 'show/season-shifted-plex-right',
        description: 'The same sheet when Plex already shows the files rightly: held back whole, nothing to move',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': seasonPlaceFixture({ plexHeld: true }) },
        steps: [{ click: 'place.season.button' }, { waitFor: 'place.plexHeld' }],
      },
      { name: 'show/season-shifted-running', description: 'Right after the OK: "Putting 3 files in their own episodes…", no button', route: '/tv/42', overrides: shifted([run({ phase: 'sent' })]) },
      { name: 'show/season-shifted-again', description: 'A season put right once and found wrong again (a pack imported over it, Dec 9): the amber line and the button, and no "Done: … files are now in their own episodes" above them', route: '/tv/42', overrides: shifted([run({ phase: 'done', placed: 3 })]) },
      { name: 'show/season-shifted-done', description: 'After it came in: the season is no longer named, and the line says how many files are in their own episodes', route: '/tv/42', overrides: shifted([run({ phase: 'done', placed: 3 })], false) },
      { name: 'show/season-shifted-put-back-held', description: 'It did not go ahead and one file could not go back to its place: the line says how many went back and that one waits on the same disk (no "nothing was lost")', route: '/tv/42', overrides: shifted([run({ phase: 'putBack', why: 'move_failed', putBack: 2, held: 1 })]) },
      {
        name: 'show/season-shifted-plex-unknown',
        description: 'The sheet when Plex could not be asked: the files are listed, an amber line says nothing is moved now and why, and there is no OK',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': (() => { const a = seasonPlaceFixture(); a.proposal.plexUnknown = true; return a; })() },
        steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.plexUnknown' }],
      },
      { name: 'show/season-shifted-put-back', description: 'A restart cut the move: every file was put back, nothing lost, try again (the button is back)', route: '/tv/42', overrides: shifted([run({ phase: 'putBack', why: 'interrupted' })]) },
      {
        name: 'show/season-shifted-aside-offer',
        description: "The owner's season: one file in the middle is another release that cannot be told; the file meant for its episode says \"the same episode already (HDTV-1080p)\", the files before it are held back, the ones after it move (one told by its size), and the other release offers \"Set this file aside\"",
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': seasonAsideFixture() },
        steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.asideTick' }],
      },
      {
        name: 'show/season-shifted-aside-ticked',
        description: 'The same sheet after ticking "Set this file aside": asked again, the whole chain moves, the joined first story fills both its parts, and the file there is said to be kept on the disk',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': ({ query }) => seasonAsideFixture(/aside=/.test(query)) },
        steps: [{ click: 'place.season.button' }, { click: 'place.season.asideTick' }, { waitFor: 'place.season.asideOn' }],
      },
      {
        name: 'show/season-shifted-aside-kept',
        description: 'After the run: the season says how many files are in their own episodes and names the file set aside, with "Put it back"',
        route: '/tv/42',
        overrides: shifted([run({ phase: 'done', files: 7, placed: 7, aside: [{ fileId: 25, name: 'The Lighthouse Keepers - S03E04 - Iron Gate [HDTV-1080p].mkv', returning: false }] })], false),
      },
      {
        name: 'show/season-shifted-aside-not-free',
        description: '"Put it back" while its episode has another file: it stays set aside, and the line says so (nothing deleted)',
        route: '/tv/42',
        overrides: { ...shifted([run({ phase: 'done', files: 7, placed: 7, aside: [{ fileId: 25, name: 'The Lighthouse Keepers - S03E04 - Iron Gate [HDTV-1080p].mkv', returning: false }] })], false), 'POST /api/show/42/aside': reply(409, { error: 'not_free' }) },
        steps: [{ click: 'place.season.asideBackButton' }, { waitFor: 'place.season.asideNotFree' }],
      },
      // Every file set aside in the season, from every run (core/src/engines/asidetrash.ts): Delete, Undo, Use this one instead.
      ...(() => {
        const three = (o = {}) => [
          // As the owner's three: none of them told by more than its library name.
          { at: 1000, fileId: 31, name: 'The Lighthouse Keepers - S03E06 - The Long Night [WEBDL-480p].mkv', size: 1.7e8, quality: 'WEBDL-480p', number: 6, hint: { has: true, number: 6, told: false }, state: 'aside', returning: false },
          { at: 2000, fileId: 32, name: 'The Lighthouse Keepers - S03E03 - Chapter 3 [HDTV-1080p].mkv', size: 1.4e9, quality: 'HDTV-1080p', number: 3, hint: { has: true, number: 3, told: false }, state: 'aside', swap: { number: 3, quality: 'HDTV-1080p', unsure: true }, returning: false },
          { at: 2000, fileId: 33, name: 'The Lighthouse Keepers - S03E05 - Chapter 5 [WEBDL-480p].mkv', size: 1.6e8, quality: 'WEBDL-480p', number: 5, hint: { has: true, number: 5, told: false }, state: 'aside', returning: false, ...o },
        ];
        return [
          { name: 'show/season-aside-three', description: 'Three files set aside by two runs: each with its size, quality and what its episode has now; Delete on each, "Use this one instead (HDTV-1080p)" on the better copy, "Put it back" where the episode has no file', route: '/tv/42', overrides: shifted([run({ phase: 'done', files: 7, placed: 7, aside: three() })], false), steps: [{ waitFor: 'place.season.asideTitle' }] },
          {
            name: 'show/season-aside-after-swap',
            description: 'After "Use this one instead" on the owner\'s word: the 480p file it replaced is set aside, saying the new file was not checked (play the episode, then delete this one)',
            route: '/tv/42',
            overrides: shifted([run({ phase: 'done', files: 1, placed: 1, aside: [{ at: 3000, fileId: 34, name: 'The Lighthouse Keepers - S03E03 - Chapter 3 [WEBDL-480p].mkv', size: 1.6e8, quality: 'WEBDL-480p', number: 3, hint: { has: true, number: 3, told: true, unchecked: true }, state: 'aside', returning: false }] })], false),
            steps: [{ waitFor: 'place.season.asideTitle' }],
          },
          {
            name: 'show/season-aside-deleted',
            description: 'One tap on Delete: "Deleted. It is kept for 7 days…" with Undo, no question asked',
            route: '/tv/42',
            overrides: { ...shifted([run({ phase: 'done', files: 7, placed: 7, aside: three() })], false), 'POST /api/show/42/aside/delete': { ok: true, until: Date.now() + 7 * 86400e3 } },
            steps: [{ click: 'place.season.asideDelete', in: '[data-place-aside="31"]' }, { waitFor: 'place.season.asideDeleted' }],
          },
          {
            name: 'show/season-aside-swap-refused',
            description: '"Use this one instead" while Plex counts the season otherwise: refused, said in plain words',
            route: '/tv/42',
            overrides: { ...shifted([run({ phase: 'done', files: 7, placed: 7, aside: three() })], false), 'POST /api/show/42/aside/swap': reply(409, { error: 'plex_other' }) },
            steps: [{ click: 'place.season.asideSwap', in: '[data-place-aside="32"]' }, { waitFor: 'place.season.asidePlexOther' }],
          },
        ];
      })(),
      // How Plex counts the show (core/src/engines/showorder.ts), and "Check every episode" (core/src/engines/episodecheck.ts).
      {
        name: 'show/numbering-differs',
        description: 'Plex counts the show otherwise than the download program: an amber card with an example season (7 against 8) and "Count them the same way"',
        route: '/tv/42',
        overrides: { '/api/show/42/numbering': { plex: 'read', ordering: 'tmdbAiring', seasons: [{ season: 3, plex: 7, engine: 8, differs: true, comparable: true }], differs: true, run: null, canRestore: false } },
        steps: [{ waitFor: 'numbering.button' }],
      },
      {
        name: 'show/numbering-running',
        description: 'Right after "Count them the same way": Plex is counting the episodes again (a few minutes), no button',
        route: '/tv/42',
        overrides: { '/api/show/42/numbering': { plex: 'read', ordering: 'aired', seasons: [{ season: 3, plex: 7, engine: 8, differs: true, comparable: true }], differs: true, run: { phase: 'checking', at: Date.now() - 60e3, from: 'tmdbAiring', to: 'aired', restore: false, verdict: null, why: null, marksBack: null, watchedSaved: 5 }, canRestore: false } },
        steps: [{ waitFor: 'numbering.running' }],
      },
      {
        name: 'show/numbering-done',
        description: 'After it: Plex counts like the download program, two watched marks were put back, the next step is named, "Put back Plex\'s own numbering", and the small "×" (Hide)',
        route: '/tv/42',
        overrides: { '/api/show/42/numbering': { plex: 'read', ordering: 'aired', seasons: [{ season: 3, plex: 8, engine: 8, differs: false, comparable: true }], differs: false, run: { phase: 'done', at: Date.now() - 10 * 60e3, from: 'tmdbAiring', to: 'aired', restore: false, verdict: 'same', why: null, marksBack: { watched: 2, unwatched: 0, progress: 0, failed: 0 }, watchedSaved: 5 }, canRestore: true } },
        steps: [{ waitFor: 'numbering.doneSame' }],
      },
      {
        name: 'show/season-shifted-bring',
        description: 'The season sheet with the other release set aside: episode 3×5 ends with no file, and the season pack still sharing has it: "Bring it from the download", ticked',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': () => { const a = seasonAsideFixture(true); const name = 'The.Lighthouse.Keepers.S03E04.Cold.Harbor.480p.WEB-DL.x264-GRP.mkv'; a.proposal.bring = [{ key: `${'ab'.repeat(20)}/${name}`, name, size: 4.2e8, episode: { id: 4205, season: 3, number: 5, title: 'Cold Harbor' }, ready: true }]; return a; } },
        steps: [{ click: 'place.season.button' }, { click: 'place.season.bringTick' }, { waitFor: 'place.season.bringCount' }],
      },
      {
        name: 'show/season-shifted-bring-refused',
        description: 'The season sheet when a download has a missing episode on another disk: listed under "In a download, but not offered", with why',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': () => { const a = seasonAsideFixture(true); a.proposal.bringRefused = [{ episode: { id: 4205, season: 3, number: 5, title: 'Cold Harbor' }, name: 'The.Lighthouse.Keepers.S03E04.Cold.Harbor.480p.WEB-DL.x264-GRP.mkv', why: 'other_disk' }]; return a; } },
        steps: [{ click: 'place.season.button' }, { waitFor: 'bring.whyTitle' }],
      },
      {
        name: 'show/season-shifted-bring-plex-unknown',
        description: 'The sheet offers an episode to bring while Plex did not answer: an amber line says it was not checked with Plex',
        route: '/tv/42',
        overrides: { ...shifted(), '/api/show/42/place': () => { const a = seasonAsideFixture(true); const name = 'The.Lighthouse.Keepers.S03E04.Cold.Harbor.480p.WEB-DL.x264-GRP.mkv'; a.proposal.bring = [{ key: `${'ab'.repeat(20)}/${name}`, name, size: 4.2e8, episode: { id: 4205, season: 3, number: 5, title: 'Cold Harbor' }, ready: true }]; a.proposal.bringPlexUnknown = true; return a; } },
        steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.bringPlexUnknown' }],
      },
      {
        name: 'show/episodes-checked-named',
        description: 'A check whose only difference is one episode Plex names otherwise, its neighbours alike: a grey note, no amber line',
        route: '/tv/42',
        overrides: { '/api/show/42/episodes-check': { check: { seriesId: 42, show: 'x', at: Date.now() - 3 * 3600e3, plex: 'read', seasons: [{ season: 1, right: 0, wrong: 0, plex: 0, unknown: 8, items: [{ season: 1, number: 2, title: 'You Will Manage', state: 'unknown', plexTitle: 'Coming Home', named: true }] }] }, hidden: false } },
        steps: [{ waitFor: 'epcheck.again' }],
      },
      {
        name: 'show/episodes-checked',
        description: '"Check every episode" after a check, with its small "×" (Hide): season 3 with one file holding another story and one Plex shows otherwise, listed; the two it cannot tell only counted; season 1 all right',
        route: '/tv/42',
        overrides: { '/api/show/42/episodes-check': { check: { seriesId: 42, show: 'x', at: Date.now() - 3 * 3600e3, plex: 'read', seasons: [{ season: 1, right: 6, wrong: 0, plex: 0, unknown: 0, items: [] }, { season: 3, right: 4, wrong: 1, plex: 1, unknown: 2, items: [{ season: 3, number: 4, title: 'Iron Gate', state: 'wrong', holds: 'Cold Harbor' }, { season: 3, number: 6, title: 'Salt Road', state: 'plex', plexTitle: 'Salt Road (2)' }, { season: 3, number: 7, title: 'Night Tide', state: 'unknown' }, { season: 3, number: 8, title: 'Glass Bay', state: 'unknown' }] }] }, hidden: false } },
        steps: [{ waitFor: 'epcheck.again' }],
      },
      {
        name: 'show/episodes-check-hidden',
        description: 'The check card hidden by the owner: no grey card, only the small "Check again" button',
        route: '/tv/42',
        overrides: { '/api/show/42/episodes-check': { check: { seriesId: 42, show: 'x', at: Date.now() - 3 * 3600e3, plex: 'read', seasons: [{ season: 3, right: 5, wrong: 0, plex: 0, unknown: 2, items: [{ season: 3, number: 7, title: 'Night Tide', state: 'unknown' }, { season: 3, number: 8, title: 'Glass Bay', state: 'unknown' }] }] }, hidden: true } },
        steps: [{ waitFor: 'epcheck.again' }],
      },
      {
        name: 'show/numbering-hidden',
        description: 'The numbering card hidden by the owner: only a small "…", tapped here, which shows "Put back Plex\'s own numbering"',
        route: '/tv/42',
        overrides: { '/api/show/42/numbering': { plex: 'read', ordering: 'aired', seasons: [{ season: 3, plex: 8, engine: 8, differs: false, comparable: true }], differs: false, run: { phase: 'done', at: Date.now() - 10 * 60e3, from: 'tmdbAiring', to: 'aired', restore: false, verdict: 'same', why: null, marksBack: null, watchedSaved: 0 }, canRestore: true, hidden: true } },
        steps: [{ clickText: '…' }, { waitFor: 'numbering.restore' }],
      },
      // The OK while the download program is at work for those episodes (core/src/engines/seasonwait.ts): kept and done later.
      ...(() => {
        const wait = (o = {}) => ({ season: 3, at: Date.now() - 5 * 60e3, phase: 'waiting', until: Date.now() + 6 * 3600e3 - 5 * 60e3, files: 3, bring: 0, downloads: [{ season: 3, number: 5, minutesLeft: 20, progress: 0.42, state: 'downloading' }], engine: false, blocked: null, end: null, why: null, endedAt: null, ...o });
        const waits = (w) => ({ '/api/show/42/shifted': { seasons: [{ season: 3, other: 3, noTitle: 1 }], unknown: false, runs: [], waits: [w] } });
        return [
          {
            name: 'show/season-wait-ok',
            description: "The OK while episode 5 of the season is downloading: the toast says which episode and about how long, and that the files go by themselves (no second tap)",
            route: '/tv/42',
            overrides: { ...shifted(), '/api/show/42/place': seasonPlaceFixture(), 'POST /api/show/42/place': { ok: true, files: 0, waiting: wait() } },
            steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.intro' }, { click: 'place.confirm' }, { waitFor: 'place.season.wait.toastThen' }],
          },
          { name: 'show/season-wait', description: 'The season while its OK waits: "Waiting for episode 5 to finish downloading (about 20 minutes left), then the 3 files are put in place by themselves", until when, and "Do not wait"; no action offered meanwhile', route: '/tv/42', overrides: waits(wait()), steps: [{ waitFor: 'place.season.wait.cancel' }] },
          { name: 'show/season-wait-engine-watching', description: "Waiting for the download program's own work (adding downloads to the library), and also until nobody watches", route: '/tv/42', overrides: waits(wait({ downloads: [], engine: true, blocked: 'viewing_now' })), steps: [{ waitFor: 'place.season.wait.cancel' }] },
          { name: 'show/season-wait-changed', description: 'The wait ended: the download changed the season, nothing was moved, open the season to see the new plan (the action is offered again)', route: '/tv/42', overrides: waits(wait({ phase: 'ended', end: 'changed', endedAt: Date.now() - 2 * 60e3 })), steps: [{ waitFor: 'place.season.button' }] },
          { name: 'show/season-wait-expired', description: 'The wait ended after 6 hours with episode 5 still not in: nothing was moved, try again', route: '/tv/42', overrides: waits(wait({ phase: 'ended', end: 'expired', why: 'downloading', downloads: [{ season: 3, number: 5, minutesLeft: null, progress: 0.31, state: 'downloading' }], endedAt: Date.now() - 2 * 60e3 })), steps: [{ waitFor: 'place.season.button' }] },
        ];
      })(),
      { name: 'show/season-shifted-move-failed', description: 'The OK refused because the show\'s disk did not answer: the sheet says nothing was moved and to try again', route: '/tv/42', overrides: { ...shifted(), '/api/show/42/place': seasonPlaceFixture(), 'POST /api/show/42/place': reply(409, { error: 'disk_unread' }) }, steps: [{ click: 'place.season.button' }, { waitFor: 'place.season.intro' }, { click: 'place.confirm' }, { waitFor: 'place.season.diskUnread' }] },
    ];
  })(),
  {
    name: 'show/episode-stop-looking',
    description: 'A missing episode of a followed season (S03E06) with the small "Stop looking for this episode" beside its buttons',
    route: '/tv/42',
    overrides: {},
    steps: [{ waitFor: 'detail.stopLooking' }],
  },
  {
    name: 'show/episode-not-looked-for',
    description: 'The same episode after "Stop looking": grey "Not looked for" instead of red "Missing", with "Look for it again"; "Download season" is gone (nothing else is missing)',
    route: '/tv/42',
    overrides: ({ now }) => {
      const d = showDetail(now, 42);
      d.seasons[0].episodes = d.seasons[0].episodes.map((e) => (e.number === 6 ? { ...e, monitored: false, status: 'skipped' } : e));
      return { '/api/show/42': d };
    },
    steps: [{ waitFor: 'detail.lookAgain' }],
  },
  {
    name: 'show/episode-stop-looking-failed',
    description: '"Stop looking" while the download engine does not answer: the line under the episode says nothing changed and to try again',
    route: '/tv/42',
    overrides: { 'POST /api/episodes/follow': reply(503, { error: 'engine_silent' }) },
    steps: [{ click: 'detail.stopLooking', in: '#ep-3-6' }, { waitFor: 'detail.followFailed' }],
  },
  {
    name: 'show/versions',
    description: 'A show page with the versions list of a missing episode open (S03E06)',
    route: '/tv/42',
    overrides: { '/api/releases': releases('The.Lighthouse.Keepers.S03E06') },
    steps: [
      { click: 'detail.versions', in: '#ep-3-6' },
      { click: 'detail.findVersions', in: '#ep-3-6' },
    ],
  },
  {
    name: 'show/versions-av1',
    description: 'The versions list with a version in AV1: a quiet note under it says the TVs may not play it directly; the other versions carry no note',
    route: '/tv/42',
    // The first version's name says AV1 (web/src/engineText.ts `isAv1`); the rest are as in show/versions.
    overrides: { '/api/releases': releases('The.Lighthouse.Keepers.S03E06').map((r, i) => (i === 0 ? { ...r, title: 'The.Lighthouse.Keepers.S03E06.2160p.WEB-DL.DDP5.1.AV1-GRP' } : r)) },
    steps: [
      { click: 'detail.versions', in: '#ep-3-6' },
      { click: 'detail.findVersions', in: '#ep-3-6' },
    ],
  },
  // --- "Share" (core/src/engines/sharemagnet.ts): asked only when tapped.
  {
    name: 'show/share-sheet',
    description: 'An episode in the library: its "⋯" sheet has "Share" beside subtitles and versions',
    route: '/tv/42',
    steps: [{ clickText: '⋯', in: '#ep-3-1' }, { wait: 500 }],
  },
  {
    name: 'show/share-private',
    description: 'Share on an episode from a private site: nothing is shared, and the page says why in plain words',
    route: '/tv/42',
    overrides: { '/api/share': { ok: false, why: 'private' } },
    steps: [{ clickText: '⋯', in: '#ep-3-1' }, { wait: 500 }, { click: 'share.button', in: '[role="dialog"]' }, { waitFor: 'share.private' }],
  },
  {
    name: 'movie/share-gone',
    description: "Share on a film whose torrent is no longer in the download program: nothing to share, only the library file is left",
    route: '/movies/7',
    overrides: { '/api/share': { ok: false, why: 'gone' } },
    steps: [{ click: 'share.button' }, { waitFor: 'share.gone' }],
  },
  {
    name: 'show/season-packs-multi',
    description: 'The season packs list with a pack of seasons 1-7 (as the shows engine lists it): it says it holds seasons 1 to 7 and offers "Only what is missing" and "Only season 3" the whole-show way, not "Whole season"; the engine\'s own objections about it are gone',
    route: '/tv/42',
    overrides: {
      '/api/releases/season': [
        { guid: 'm-1', indexerId: 21, indexer: 'Public Site A (Prowlarr)', title: 'The Lighthouse Keepers (2009) S01-07 S01-S07 (1080p BluRay x265 10bit AAC 2.0-GRP)', size: 187e9, seeders: 133, quality: 'Bluray-1080p', score: 0, rejected: false, rejections: [], ageHours: 900, multi: { from: 1, to: 7 }, magnetUrl: `magnet:?xt=urn:btih:${'cd'.repeat(20)}` },
        ...releases('The.Lighthouse.Keepers.S03').slice(1, 3),
      ],
    },
    steps: [{ click: 'packs.choose', in: '#season-3' }, { click: 'packs.find', in: '#season-3' }, { waitFor: 'packs.multiSeasons' }],
  },
  {
    name: 'show/episode-from-pack-let-go',
    description: 'One missing episode (S03E06) out of a season pack: "only this episode" on a pack that is being let go right now (Core answers 409 pack_let_go) says why, and to pick another pack',
    route: '/tv/42',
    overrides: {
      '/api/releases/season': releases('The.Lighthouse.Keepers.S03'),
      // As the grab-pack route answers while the pack's jobs are marked `releasing` (nothing saved, Sonarr not asked).
      'POST /api/releases/grab-pack': reply(409, { error: 'pack_let_go' }),
    },
    steps: [
      { click: 'detail.versions', in: '#ep-3-6' },
      { click: 'packs.findForEpisode', in: '#ep-3-6' },
      // The second pack, a public one.
      { click: 'packs.onlyEpisode', in: '#ep-3-6 li:nth-of-type(2)' },
      { waitFor: 'packs.letGo' },
    ],
  },
  {
    name: 'show/versions-av1-tv',
    description: 'The versions list with a version in AV1 while a TV is known not to play AV1 as it is: the note under it names that TV',
    route: '/tv/42',
    overrides: {
      '/api/releases': releases('The.Lighthouse.Keepers.S03E06').map((r, i) => (i === 0 ? { ...r, title: 'The.Lighthouse.Keepers.S03E06.2160p.WEB-DL.DDP5.1.AV1-GRP' } : r)),
      // GET /api/tvs/av1 (core/src/routes/tv.ts): the names of the TVs known not to play it, and how many are known to.
      '/api/tvs/av1': { no: [TVS_AV1[0].name], yes: 1 },
    },
    steps: [
      { click: 'detail.versions', in: '#ep-3-6' },
      { click: 'detail.findVersions', in: '#ep-3-6' },
    ],
  },
  {
    name: 'movie/tv-av1',
    description: "A film's page when the film is AV1 and one TV is known not to play AV1 as it is: one quiet line under the Watch on TV buttons names that TV, before any tap; the other TV has no line",
    route: '/movies/7',
    overrides: { '/api/tvs': TVS_AV1, 'POST /api/tvs/play-check': playCheckAv1() },
  },
  {
    name: 'movie/versions',
    description: 'A movie page with its versions list open',
    route: '/movies/7',
    overrides: { '/api/releases': releases('The.Salt.Road.2024') },
    steps: [{ click: 'detail.findVersions' }],
  },
  // One version found on three sites is one card (web/src/versiongroups.ts), and a long name of dots only still fits.
  {
    name: 'movie/versions-grouped',
    description: 'The versions list with one version found on three sites (one card, "Also on"), one seeder, and a long name of dots only',
    route: '/movies/7',
    overrides: () => {
      const list = releases('The.Salt.Road.2024');
      const twin = (i, title, indexer, seeders) => ({ ...list[1], guid: `g-twin-${i}`, indexerId: 40 + i, indexer, title, seeders });
      return {
        '/api/releases': [
          list[0],
          list[1],
          twin(1, 'The Salt Road 2024 1080p BluRay x264 DTS-HD MA 5 1-GRP', 'Public Site B (Prowlarr)', 30),
          twin(2, 'the_salt_road_2024_1080p_bluray_x264_dts-hd_ma_5.1-grp', 'Public Site C (Prowlarr)', 7),
          { ...list[2], guid: 'g-long', title: 'The.Salt.Road.2024.Extended.Directors.Cut.Remastered.1080p.WEB-DL.DDP5.1.Atmos.H.264-SOMEVERYLONGGROUPNAME', seeders: 1 },
          list[3],
        ],
      };
    },
    steps: [{ click: 'detail.findVersions' }],
  },
  // The subtitles window after a search while sites rest (GET /api/subtitles/sites, the search's `all_resting`).
  ...[
    ['show/subtitles-site-resting', 'The subtitles window after a search that found nothing while one site rests on its daily limit until an hour later today', (now) => [rest('opensubtitlescom', 'OpenSubtitles', 'limit', now + 2 * 3600e3), ok('subdl', 'SubDL'), ok('wizdom', 'Wizdom')], []],
    ['show/subtitles-sites-three', 'The subtitles window after a search that found nothing while three sites rest: a daily limit until tomorrow, the Hebrew site answering with an error, a refused sign-in', (now) => [rest('opensubtitlescom', 'OpenSubtitles', 'limit', now + 2 * 3600e3), rest('subdl', 'SubDL', 'limit', tomorrowAt(now, 2, 15)), rest('wizdom', 'Wizdom', 'site_error', now + 10 * 60e3), rest('subsource', 'SubSource', 'signin'), ok('yifysubtitles', 'YIFY')], []],
    ['show/subtitles-sites-all', 'The subtitles window after a search no site was asked for: every site rests, with the earliest hour above', (now) => [rest('opensubtitlescom', 'OpenSubtitles', 'limit', now + 2 * 3600e3), rest('subdl', 'SubDL', 'limit'), rest('wizdom', 'Wizdom', 'site_error')], reply(503, { error: 'all_resting' })],
  ].map(([name, description, sites, search]) => ({
    name,
    description,
    route: '/tv/42',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/subtitles/sites': { sites: sites(now) },
      '/api/subtitles/episode/3001': { present: [], missing: [{ code2: 'he', name: 'Hebrew' }, { code2: 'en', name: 'English' }] },
      '/api/subtitles/episode/3001/translate': { hebrew: false, job: null },
      '/api/subtitles/episode/3001/search': search,
    }),
    steps: [{ clickText: '⋯', in: '#ep-3-1' }, { wait: 500 }, { click: 'detail.subtitles', in: '[role="dialog"]' }, { click: 'subs.search' }, { wait: 600 }],
  })),
  {
    name: 'show/subtitles-paused',
    description: 'The subtitles dialog of an episode while subtitles are paused for a library copy',
    route: '/tv/42',
    // A dialog: the screen as the phone shows it, not the whole page behind it.
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/library-move': copy(now),
      // Core refuses every subtitle call but the accounts while Bazarr is stopped for the copy (routes/subtitles.ts).
      '/api/subtitles/episode/3001': reply(503, { error: 'subtitles_paused_copy' }),
      '/api/subtitles/episode/3001/translate': reply(503, { error: 'subtitles_paused_copy' }),
    }),
    steps: [{ clickText: '⋯', in: '#ep-3-1' }, { wait: 500 }, { click: 'detail.subtitles', in: '[role="dialog"]' }],
  },
  // The subtitles window of a film whose only English subtitles are two text tracks inside an MP4 that the engine
  // cannot read: Core's answers as routes/subtitles.ts gives them (`viewOf`).
  ...[
    ['movie/subtitles-unreadable', 'The subtitles window opened after a translation failed: the English tracks inside the video are in a format that cannot be translated from (mov_text)', { status: 'failed', progress: 0, max: 0, message: 'source_unreadable', codec: 'mov_text', words: 'Failed to extract an unsupported embedded subtitles codec mov_text', stuck: false }],
    ['movie/subtitles-starting', 'The subtitles window opened while the translation is still starting (the engine has not taken it yet)', { status: 'starting', progress: 0, max: 0, message: '', stuck: false }],
    ['movie/subtitles-extracting', 'The subtitles window while CineHarbor takes the English track out of the video file, before translating from it', { status: 'starting', progress: 0, max: 0, message: 'extracting', stuck: false }],
    // Every English track inside the video a picture (a Blu-ray's PGS): the sites searched for an English text subtitle.
    ['movie/subtitles-searching-english', 'The subtitles window while the English tracks inside the video are pictures and the sites are searched for an English text subtitle to translate from', { status: 'starting', progress: 0, max: 0, message: 'searching_english', stuck: false }],
    ['movie/subtitles-image-none', 'The subtitles window after a translation of a film whose English tracks are all pictures, with no English text subtitle on the sites either', { status: 'failed', progress: 0, max: 0, message: 'image_no_english', codec: null, stuck: false }],
    ['movie/subtitles-engine-silent', 'The subtitles window while the subtitle engine does not answer: Core says what its record saw last (running, 40%)', { status: 'running', progress: 40, max: 100, message: '', stuck: false }, { engineSilent: true }],
    // CineHarbor's own line (the engine is given one translation at a time): waiting with nobody else ahead, with three ahead.
    ['movie/subtitles-queued', 'The subtitles window while the translation waits in CineHarbor’s line: another translation is ahead of it', { status: 'queued', progress: 0, max: 0, message: '', stuck: false, place: 1 }],
    ['movie/subtitles-queued-place', 'The subtitles window while the translation waits in CineHarbor’s line with three ahead of it', { status: 'queued', progress: 0, max: 0, message: '', stuck: false, place: 3 }],
    ['movie/subtitles-sending-silent', 'The subtitles window while the request is on its way and the engine does not answer', { status: 'starting', progress: 0, max: 0, message: '', stuck: false }, { engineSilent: true }],
    ['movie/subtitles-not-shown', 'The subtitles window after the engine answered the request but does not show its job yet (the list was read)', { status: 'starting', progress: 0, max: 0, message: '', stuck: false }, { notShown: true }],
    // A job with the engine and no percent yet (one line says so); and the states in which nothing is with the engine,
    // each with its own sentence and without that line (routes/subtitles.ts `viewOf`, web/src/translatewindow.ts).
    ['movie/subtitles-running-no-number', 'The subtitles window while the engine runs the translation and has given no number yet: "Translating…" with no percent, and one line that says the engine has it', { status: 'running', progress: 0, max: 0, message: '', stuck: false, jobId: 138 }],
    ['movie/subtitles-waiting-engine', 'The subtitles window while the translation waits in the engine’s own queue: no percent, the line that says the engine has it', { status: 'pending', progress: 0, max: 0, message: '', stuck: false, jobId: 138 }],
    ['movie/subtitles-lost-waiting', 'The subtitles window while a request whose job the engine dropped waits its ten minutes before it is sent again: its own sentence, not "starting" and not "sent"', { status: 'queued', progress: 0, max: 0, message: 'lost_waiting', stuck: false, place: 1 }],
    ['movie/subtitles-partial', 'The subtitles window after a translation that stopped in the middle and left a Hebrew file with part of the lines', { status: 'failed', progress: 0, max: 0, message: 'translation_partial', codec: null, words: '1184/2345', stuck: false }, null, true],
    ['movie/subtitles-unchecked', 'The subtitles window after a translation that ended with an error while a Hebrew file was written that could not be compared with the English one', { status: 'failed', progress: 0, max: 0, message: 'translation_unchecked', codec: null, words: 'Gemini translation error: quota', stuck: false }, null, true],
  ].map(([name, description, job, extra, heWritten]) => ({
    name,
    description,
    route: '/movies/7',
    fullPage: false,
    overrides: {
      // (A try that left a Hebrew file: the engine lists it, so it is on disk and not missing.)
      '/api/subtitles/movie/7': {
        present: [
          { code2: 'en', name: 'English', path: null, forced: false, hi: false },
          { code2: 'en', name: 'English', path: null, forced: false, hi: false },
          ...(heWritten ? [{ code2: 'he', name: 'Hebrew', path: '/data/Movies/The Salt Road (2024)/The.Salt.Road.2024.1080p.BluRay.x264.DTS-HD.MA.5.1-GRP.he.srt', forced: false, hi: false }] : []),
        ],
        missing: heWritten ? [] : [{ code2: 'he', name: 'Hebrew' }],
      },
      '/api/subtitles/movie/7/translate': { hebrew: false, job, ...(extra ?? {}) },
    },
    steps: [{ click: 'detail.findSubtitles' }],
  })),
  // A film whose English subtitles inside the video are Blu-ray pictures, read as text on the Mac (routes/subocr.ts,
  // docs 9.27): Core's answers as `/ocr` and `viewOf` give them, with the card's step, its percent and its times.
  ...[
    ['movie/subtitles-read-offer', 'The subtitles window after a translation ended because the English subtitles are pictures: the offer to read them on the Mac', () => ({ status: 'failed', progress: 0, max: 0, message: 'image_no_english', codec: null, stuck: false }), () => ({ state: 'none' })],
    // The owner's case of 30 November: the tap a moment ago, an earlier translation's failure still kept by Core.
    ['movie/subtitles-reading-begun', 'The subtitles window right after "Read the built-in English subtitles": the card at the top, step 1, no percent yet and why; no red line from the earlier translation; no Translate', () => ({ status: 'failed', progress: 0, max: 0, message: 'source_is_image', codec: null, stuck: false }), (now) => ({ state: 'extract', percent: 2, step: 'extract', stepPercent: null, since: now - 20e3, etaMs: null })],
    ['movie/subtitles-reading-extract', 'The subtitles window while the subtitles are taken out of the film: step 1 at 42%, the time left, started when and for how long', () => ({ status: 'starting', progress: 42, max: 100, message: 'reading', stuck: false }), (now) => ({ state: 'extract', percent: 2, step: 'extract', stepPercent: 42, since: now - 11 * 60e3, etaMs: 15 * 60e3 })],
    ['movie/subtitles-reading', 'The subtitles window while the subtitle pictures are read: step 2 at 25%', () => ({ status: 'starting', progress: 25, max: 100, message: 'reading', stuck: false }), (now) => ({ state: 'ocr', percent: 27, step: 'read', stepPercent: 25, since: now - 60e3, etaMs: 3 * 60e3 })],
    ['movie/subtitles-reading-clean', 'The subtitles window while the read text is cleaned and written: step 3', () => ({ status: 'starting', progress: 50, max: 100, message: 'reading', stuck: false }), (now) => ({ state: 'clean', percent: 96, step: 'clean', stepPercent: 50, since: now - 3e3, etaMs: null })],
    ['movie/subtitles-reading-watching', 'The subtitles window while the reading waits for a viewing to end: the bar stands, with why and since when', () => ({ status: 'starting', progress: 25, max: 100, message: 'reading', stuck: false }), (now) => ({ state: 'ocr', percent: 27, held: 'watching', step: 'read', stepPercent: 25, since: now - 40 * 60e3, etaMs: null, heldSince: now - 25 * 60e3 })],
    ['movie/subtitles-read-translating', 'The subtitles window after the subtitles were read, while the translation they asked runs: step 4 at 12%, the English file to keep', () => ({ status: 'running', progress: 12, max: 100, message: '', stuck: false, jobId: 140 }), (now) => ({ state: 'handed', percent: 100, handed: 'asked', lines: 1724, file: true, step: 'translate', stepPercent: 12, since: now - 2 * 60e3, etaMs: null, translation: 'running' }), true],
    ['movie/subtitles-read-earlier', 'The subtitles window after the English was read from the film, its file deleted and the Hebrew translated later from another English file: the reading is said as earlier, with Read them again', () => null, () => ({ state: 'handed', percent: 100, handed: 'asked', lines: 1619, file: true, later: true })],
    ['movie/subtitles-read-not-beside', 'The subtitles window after the picture subtitles were read while a file of the English subtitle’s name was already beside the film: not written there, the read file to keep', () => null, () => ({ state: 'handed', percent: 100, handed: 'file_there', lines: 1724, file: true })],
    ['movie/subtitles-read-failed', 'The subtitles window after reading the picture subtitles failed: what happened, Details, and Try again', () => ({ status: 'failed', progress: 0, max: 0, message: 'image_ocr_failed', codec: null, words: 'step_failed', stuck: false }), () => ({ state: 'failed', reason: 'step_failed', words: 'taking the track 0:3 out of the film (ffmpeg): exit code 1' })],
    // The owner's case of 30 November (0.9.343): the reader could not start; Core also keeps the translation's failure.
    ['movie/subtitles-read-reader-broken', 'The subtitles window after the reading tool could not start: the reading’s sentence and its own words under Details, never stacked with the translation’s old failure about pictures', () => ({ status: 'failed', progress: 0, max: 0, message: 'image_ocr_failed', codec: null, words: 'reader_broken', stuck: false }), () => ({ state: 'failed', reason: 'reader_broken', words: "the reader's self-test (its version): exit code 127 — it said: Error loading shared library libwebpmux.so.3: No such file or directory (needed by <a path>)" })],
    // Read by the reader of 0.9.344 or before (it could read a film's subtitles out of step): "Read them again", and the film's other English tracks.
    ['movie/subtitles-read-older', 'The subtitles window of a film read by an older reader: said, with Read them again, and the film’s two other English picture tracks to read instead', () => null, () => ({ state: 'handed', percent: 100, handed: 'asked', lines: 1619, file: true, older: true, track: 4, tracks: [{ index: 4, title: null, deaf: false, frames: 2540 }, { index: 3, title: 'English SDH', deaf: true, frames: 2840 }, { index: 5, title: null, deaf: false, frames: 1960 }] }), true],
    ['movie/subtitles-read-self-check', 'The subtitles window after the self-check found the times read out of step with the film’s own: nothing written, and what to do', () => null, () => ({ state: 'failed', reason: 'self_check', words: "the times read differ from ffprobe's: first subtitle: ours 10.000 s, ffprobe 13.000 s", track: 4, tracks: [{ index: 4, title: null, deaf: false, frames: null }, { index: 3, title: 'English SDH', deaf: true, frames: null }] })],
    ['movie/subtitles-read-stopped', 'The subtitles window after the owner stopped the reading: said quietly, no red line, and it can be begun again', () => ({ status: 'failed', progress: 0, max: 0, message: 'ocr_stopped', codec: null, stuck: false }), () => ({ state: 'failed', reason: 'stopped' })],
  ].map(([name, description, job, ocr, enWritten]) => ({
    name,
    description,
    route: '/movies/7',
    fullPage: false,
    overrides: ({ now }) => ({
      '/api/subtitles/movie/7': {
        present: [
          { code2: 'en', name: 'English', path: null, forced: false, hi: false },
          { code2: 'en', name: 'English', path: null, forced: false, hi: true },
          ...(enWritten ? [{ code2: 'en', name: 'English', path: '/data/Movies/The Salt Road (2024)/The.Salt.Road.2024.2160p.BluRay.REMUX-GRP.en.srt', forced: false, hi: false, file_size: 88_000 }] : []),
        ],
        missing: [{ code2: 'he', name: 'Hebrew' }],
      },
      '/api/subtitles/movie/7/translate': { hebrew: false, job: job() },
      '/api/subtitles/movie/7/ocr': { available: true, pictures: true, percent: null, held: null, reason: null, words: null, handed: null, lines: null, file: false, askedAt: now - 15 * 60e3, step: null, stepPercent: null, since: null, etaMs: null, heldSince: null, ...ocr(now) },
    }),
    steps: [{ click: 'detail.findSubtitles' }],
  })),
  // The same card, small, on the film's page (outside the window).
  {
    name: 'movie/reading-line',
    description: 'The film’s page while its built-in English subtitles are taken out of the film: the small card under its buttons, step 1 at 42%',
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/subtitles/movie/7/ocr': { available: true, pictures: true, state: 'extract', percent: 2, held: null, reason: null, words: null, handed: null, lines: null, file: false, askedAt: now - 15 * 60e3, step: 'extract', stepPercent: 42, since: now - 11 * 60e3, etaMs: 15 * 60e3, heldSince: null },
    }),
  },
  {
    name: 'movie/subtitles-paused-line',
    description: 'The subtitles window after a tap, while the translation waits in the line and a library copy has stopped subtitles: the paused sentence, and that it starts by itself when the copy ends',
    route: '/movies/7',
    fullPage: false,
    overrides: {
      '/api/subtitles/movie/7': { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [{ code2: 'he', name: 'Hebrew' }] },
      // The status as Core answers while subtitles are stopped on purpose (the hook's 503); the request had been taken.
      '/api/subtitles/movie/7/translate': reply(503, { error: 'subtitles_paused_copy' }),
      'POST /api/subtitles/movie/7/translate': { ok: true, starting: true },
    },
    steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.translate' }, { waitFor: 'subs.translateGoesOn.subtitles_paused_copy' }],
  },
  ...['subtitles_paused_held', 'subtitles_paused_copy'].map((code) => ({
    name: `movie/subtitles-paused-running-${code === 'subtitles_paused_copy' ? 'copy' : 'held'}`,
    description: `The subtitles window over a translation that was running (40%) when subtitles stopped (${code === 'subtitles_paused_copy' ? 'a library copy' : 'the engines held'}): the paused sentence, and that the translation starts by itself afterwards`,
    route: '/movies/7',
    fullPage: false,
    overrides: {
      '/api/subtitles/movie/7': { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [{ code2: 'he', name: 'Hebrew' }] },
      // The window opened, the tap, a look while it ran, then the hook's 503 once subtitles stopped.
      '/api/subtitles/movie/7/translate': (req) =>
        req.count === 0
          ? { hebrew: false, job: null }
          : req.count === 1
            ? { hebrew: false, job: { status: 'running', progress: 40, max: 100, message: 'Translating from EN to HE using Gemini', stuck: false, jobId: 1 } }
            : reply(503, { error: code }),
      'POST /api/subtitles/movie/7/translate': { ok: true, starting: true },
    },
    steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.translate' }, { wait: 5000 }, { waitFor: `subs.translateGoesOn.${code}` }],
  })),
  {
    name: 'movie/subtitles-stuck-ahead',
    description: 'The subtitles window of a title waiting in the line behind a translation that has not moved for ten minutes: its own block, and the button that restarts the subtitle engine',
    route: '/movies/7',
    fullPage: false,
    overrides: {
      '/api/subtitles/movie/7': { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [{ code2: 'he', name: 'Hebrew' }] },
      '/api/subtitles/movie/7/translate': { hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck: true, place: 1 } },
    },
    steps: [{ click: 'detail.findSubtitles' }, { waitFor: 'subs.translateStuckAhead' }],
  },
  {
    name: 'movie/subtitles-restart-no-answer',
    description: 'The subtitles window after a tap on "Restart the subtitle engine" that got no answer (cut from away, or docker failed): it may still be coming up, nothing is lost, and the window keeps checking',
    route: '/movies/7',
    fullPage: false,
    overrides: {
      '/api/subtitles/movie/7': { present: [{ code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [{ code2: 'he', name: 'Hebrew' }] },
      '/api/subtitles/movie/7/translate': { hebrew: false, job: { status: 'queued', progress: 0, max: 0, message: '', stuck: true, place: 1 } },
      'POST /api/subtitles/translate/restart': reply(500, { error: 'docker restart cineharbor-bazarr failed (1)' }),
    },
    steps: [{ click: 'detail.findSubtitles' }, { waitFor: 'subs.translateStuckAhead' }, { click: 'subs.translateRestartEngine' }, { waitFor: 'subs.translateRestartNoAnswer' }],
  },
  // A move of this film tapped while it plays on a TV: Core saved it as waiting for that viewing (LibraryDisks.move,
  // `itemPlacement`'s `waiting`), and starts it by itself 2 minutes after the viewing ends. Only "Cancel" is offered.
  {
    name: 'movie/move-waits-title',
    description: 'A move of this film to the second disk waits because the film plays on a TV now: where it plays, that it moves by itself after, and Cancel',
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/library-disks/item': { disk: 'main', moving: false, bytes: 52e9, waiting: { id: 'w1731265392000', to: 'fast-ssd', tv: 'Den TV', unknown: false, at: now - 3 * 60e3, starting: false }, waitEnded: null },
    }),
  },
  {
    name: 'movie/move-wait-expired',
    description: 'A move of this film waited a whole day for the viewing to end and was not started: said plainly, and the disks are offered again',
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/library-disks/item': { disk: 'main', moving: false, bytes: 52e9, waiting: null, waitEnded: { outcome: 'expired', to: 'fast-ssd', endedAt: now - 60 * 60e3 } },
    }),
  },
  {
    name: 'movie/viewing-move-waiting',
    description: 'A move of this movie to the second disk waits for the end of a viewing (found again after a reload)',
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/viewing': watching(now, { waiting: [{ id: '1731265392000', job: 'move', at: new Date(now - 3 * 60e3).toISOString(), kind: 'movie', n: 1, to: 'fast-ssd', ids: [7] }] }),
    }),
  },
  {
    name: 'movie/viewing-move-after-disconnected',
    description: 'The viewing ended; this movie\'s move still waits while a disk is being disconnected',
    route: '/movies/7',
    overrides: ({ now }) => ({
      // Core saves the disconnect record first (stage 'stopping') and only then stops the engines and ejects the
      // disk: meanwhile the movie still answers and both disks are still mounted.
      '/api/library-disks': disks({
        disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })],
        disconnected: { slug: 'fast-ssd', name: 'Fast SSD', at: now - 60e3, stage: 'stopping' },
      }),
      '/api/viewing': viewing({ seenAt: new Date(now - 30 * 60e3).toISOString(), waitingFor: 'disconnected', waiting: [{ id: '1731265392000', job: 'move', at: new Date(now - 45 * 60e3).toISOString(), kind: 'movie', n: 1, to: 'fast-ssd', ids: [7] }] }),
    }),
  },
  {
    name: 'movie/viewing-move-behind-cleanup',
    description: 'The viewing ended; this movie\'s move waits for a move to the Trash that is still moving its titles: only "Don\'t start it" is offered',
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/viewing': viewing({
        seenAt: new Date(now - 6 * 60e3).toISOString(),
        waitingFor: null,
        waiting: [{ id: '1731265392000', job: 'move', at: new Date(now - 20 * 60e3).toISOString(), kind: 'movie', n: 1, to: 'fast-ssd', ids: [7], waitsFor: 'cleanup' }],
        done: [{ id: '1731265400000', job: 'cleanup', at: new Date(now - 60e3).toISOString(), outcome: 'starting' }],
      }),
    }),
  },
  // What a tap on the waiting line's own buttons got back stays under it (the page's disks are asked again
  // meanwhile, apart from the page's own move tap).
  ...[
    ['movie/viewing-move-start-refused', '"Start now anyway" refused by Core (a disk disconnect began meanwhile): it says it cannot start now', 'start', reply(409, { error: 'cannot_start_now', waitingFor: 'disconnected' }), 'viewing.job.startAnyway', 'viewing.job.cannotNow'],
    ['movie/viewing-move-cancel-no-answer', '"Don\'t start it" got no answer from home: it says so under the line', 'cancel', drop(), 'viewing.job.cancel', 'viewing.job.noAnswer'],
  ].map(([name, what, action, answer, button, said]) => ({
    name,
    description: `The viewing ended; this movie's move waits its turn. ${what}`,
    route: '/movies/7',
    overrides: ({ now }) => ({
      '/api/library-disks': disks({ disks: [mainDisk(), mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, freeBytes: 2.86e12 })] }),
      '/api/viewing': viewing({ seenAt: new Date(now - 6 * 60e3).toISOString(), waitingFor: null, waiting: [{ id: '1731265392000', job: 'move', at: new Date(now - 45 * 60e3).toISOString(), kind: 'movie', n: 1, to: 'fast-ssd', ids: [7] }] }),
      [`POST /api/viewing/after/1731265392000/${action}`]: answer,
    }),
    // Long enough for the answers asked again after the tap: the sentence must still be there.
    steps: [{ click: button }, { waitFor: said }, { wait: 1500 }, { waitFor: said }],
  })),
  // A film from a disc: eight subtitle tracks inside the video (two English, one of them for the hard of hearing, an
  // English commentary the engine cannot tell from plain English, Malay, two kinds of Spanish, two Indonesian) and a
  // Hebrew file beside it. The engine's answer as Core passes it on (the present/missing routes in routes/subtitles.ts).
  {
    name: 'movie/subtitles-many-inside',
    description: 'The subtitles window of a film with eight subtitle tracks inside the video and a Hebrew file beside it: the file\u2019s chip first, then every track in one short row; nothing is "missing"',
    route: '/movies/7',
    fullPage: false,
    overrides: {
      '/api/subtitles/movie/7': {
        present: [
          { code2: 'en', name: 'English', path: null, forced: false, hi: false },
          { code2: 'en', name: 'English', path: null, forced: false, hi: true },
          { code2: 'ms', name: 'Malay', path: null, forced: false, hi: false },
          { code2: 'es', name: 'Spanish', path: null, forced: false, hi: false },
          { code2: 'ea', name: 'Latin American Spanish', path: null, forced: false, hi: false },
          { code2: 'en', name: 'English', path: null, forced: false, hi: false },
          { code2: 'id', name: 'Indonesian', path: null, forced: false, hi: false },
          { code2: 'id', name: 'Indonesian', path: null, forced: false, hi: false },
          { code2: 'he', name: 'Hebrew', path: '/data/Movies/The Salt Road (2024)/The Salt Road (2024) - Bluray-1080p.he.srt', forced: false, hi: false, file_size: 61234 },
        ],
        missing: [],
      },
      '/api/subtitles/movie/7/translate': { hebrew: true, job: null },
    },
    steps: [{ click: 'detail.findSubtitles' }, { wait: 500 }],
  },
  // What is left of the punctuation trial in the subtitles window (routes/rtltrial.ts, web/src/components/SubtitleTrial.tsx).
  // The trial is over and no longer offered (its answer is Settings → Subtitles, settings/marks-*): a FILM's window
  // shows only trial files still on a disk, with their removal; an episode's window never had any.
  // Core's answers as `viewOf` in routes/rtltrial.ts gives them.
  ...(() => {
    const HE = '/data/Movies/The Salt Road (2024)/The Salt Road (2024) - Bluray-1080p.he.srt';
    const subs = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [] };
    const trial = (over = {}) => ({
      kind: 'movie',
      id: 7,
      at: Date.now() - 60e3,
      state: 'written',
      files: [['A', 'wrap'], ['B', 'isolate'], ['C', 'moved'], ['D', 'plain']].map(([letter, way]) => ({ letter, label: `trial-${letter}-${way}`, name: `The Salt Road (2024) - Bluray-1080p.trial-${letter}-${way}.he.srt` })),
      ...over,
    });
    const base = (name, description, answer, extra = {}, steps = []) => ({
      name,
      description,
      route: '/movies/7',
      fullPage: false,
      overrides: { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/trial': answer, ...extra },
      steps: [{ click: 'detail.findSubtitles' }, { wait: 500 }, ...steps],
    });
    return [
      base('movie/trial-not-offered', 'The subtitles window of a film with a Hebrew .srt file and no trial files on the disk: the punctuation trial is over and nothing of it is shown', { trial: null }),
      base('movie/trial-written', 'The same window with trial files still beside the film: the four files by letter and name, that the trial is over, and "Remove the trial files"', { trial: trial() }),
      base('movie/trial-elsewhere', 'The same window while trial files are beside another film: it says so and offers to remove them from here', { trial: trial({ id: 8 }) }),
      base('movie/trial-not-found', 'Remove tapped when the trial files are nowhere to be found: it says so (never "removed") and what to do', { trial: trial() }, { 'POST /api/subtitles/trial/remove': { ok: true, removed: 0, found: false }, '/api/subtitles/trial': ({ count }) => ({ trial: count >= 1 ? null : trial() }) }, [{ click: 'subs.trial.remove' }, { wait: 700 }]),
      {
        name: 'show/trial-not-offered',
        description: 'The subtitles window of an EPISODE with a Hebrew .srt file: nothing of the punctuation trial (it was for films only)',
        route: '/tv/42',
        fullPage: false,
        overrides: { '/api/subtitles/episode/3001': { present: [{ code2: 'he', name: 'Hebrew', path: '/data/TV/Made Up Harbour/Season 03/Made Up Harbour - S03E01.he.srt', forced: false, hi: false }], missing: [] }, '/api/subtitles/episode/3001/translate': { hebrew: true, job: null } },
        steps: [{ clickText: '⋯', in: '#ep-3-1' }, { wait: 500 }, { click: 'detail.subtitles', in: '[role="dialog"]' }, { wait: 500 }],
      },
    ];
  })(),
  // The timing of a subtitle file (routes/subtiming.ts, web/src/components/SubtitleTiming.tsx): a Hebrew .srt file and an
  // English track inside the video; the Timing control opened under the list. Core's answers as `timing.viewOf` gives them.
  ...(() => {
    const HE = '/data/Movies/Cove Line (2026)/Cove Line.he.srt';
    const now = Date.now();
    const subs = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [] };
    const file = (over = {}) => ({ path: HE, total: 0, known: true, why: null, origin: 1, act: null, progress: null, by: null, last: null, ...over });
    const base = (name, description, f, extra = {}, steps = []) => ({
      name,
      description,
      route: '/movies/7',
      fullPage: false,
      overrides: { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/movie/7/timing': { files: [f] }, ...extra },
      steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.timing.open' }, { wait: 400 }, ...steps],
    });
    const refusal = (code, status, body = {}) =>
      base(`movie/timing-refused-${code.replace(/_/g, '-')}`, `The timing of a subtitle file after "Re-time to the sound" was refused (${code})`, file(), { 'POST /api/subtitles/movie/7/timing/retime': reply(status, { error: code, ...body }) }, [{ click: 'subs.timing.retime' }, { wait: 600 }]);
    const EN = '/data/Movies/Cove Line (2026)/Cove Line.en.srt';
    const two = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: EN, forced: false, hi: false }], missing: [] };
    const after = (name, description, f, answer, extra = {}) =>
      base(name, description, f, { 'POST /api/subtitles/movie/7/timing': answer, ...extra }, [{ click: 'subs.timing.earlier' }, { wait: 900 }]);
    // The third pass (W1, W2): the file is read again while any act is out, so the buttons come back by themselves.
    // Answers that change with the reads: made anew for every picture.
    const reads = (name, description, post, timing, extra, steps) => ({
      name,
      description,
      route: '/movies/7',
      fullPage: false,
      overrides: () => {
        const s = { posted: false, reads: 0 };
        return {
          '/api/subtitles/movie/7': subs,
          '/api/subtitles/movie/7/translate': { hebrew: true, job: null },
          '/api/subtitles/movie/7/timing': () => ({ files: [timing(s)] }),
          ...(post ? { [post.key]: () => ((s.posted = true), post.answer) } : {}),
          ...extra(s),
        };
      },
      steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.timing.open' }, { wait: 400 }, ...steps],
    });
    const stepOut = (s) => (!s.posted ? file() : ++s.reads === 1 ? file({ act: 'step', by: 'hand' }) : file({ total: 500, last: { what: 'moved', ms: null, at: Date.now() } }));
    return [
      reads('movie/timing-step-out', 'A step whose connection was cut while Core’s step is still out: the buttons held, no "you can tap again"', { key: 'POST /api/subtitles/movie/7/timing', answer: drop() }, stepOut, () => ({}), [{ click: 'subs.timing.later' }, { wait: 1500 }]),
      reads('movie/timing-step-out-ended', 'The same, read again 5 s later: the step ended, the buttons are back and the line says where the file stands', { key: 'POST /api/subtitles/movie/7/timing', answer: drop() }, stepOut, () => ({}), [{ click: 'subs.timing.later' }, { waitFor: 'subs.timing.moved' }, { wait: 300 }]),
      reads('movie/timing-busy-step-ended', 'A tap refused as busy while another device’s step was out, read again 5 s later: the buttons are back, and the amber line "another change is still in progress" is gone (no longer true)', { key: 'POST /api/subtitles/movie/7/timing', answer: reply(409, { error: 'busy', words: null, timing: file({ act: 'step', by: 'hand' }) }) }, (s) => (s.posted ? file({ total: -500, last: { what: 'moved', ms: null, at: Date.now() } }) : file()), () => ({}), [{ click: 'subs.timing.later' }, { waitFor: 'subs.timing.totalEarlier' }, { wait: 300 }]),
      {
        ...reads('movie/timing-read-noanswer', 'The timing opened while home did not answer (a bare 502): "could not be read right now", never "you can tap again"', null, file, () => ({}), []),
        overrides: () => {
          let n = 0;
          return { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/movie/7/timing': () => (++n === 1 ? reply(502, 'Bad Gateway') : { files: [file()] }) };
        },
      },
      reads('movie/timing-retime-cut', 'A re-time whose answer the tunnel cut, read again: it runs, and the "no answer" line is taken away', { key: 'POST /api/subtitles/movie/7/timing/retime', answer: reply(502, 'Bad Gateway') }, (s) => (s.posted ? file({ act: 'retime', progress: 10, by: 'hand' }) : file()), () => ({}), [{ click: 'subs.timing.retime' }, { waitFor: 'subs.timing.retiming' }, { wait: 600 }]),
      // The second pass (U7-U14): each cause of "not known" its own sentence, an answer cut on its way, a count begun
      // again, a Core from before, the two files of a title each opened, and a refusal while the file is re-timed.
      // A Hebrew file that came with the download under a name the subtitle engine does not list ("….Hebrew.srt"):
      // Core names it apart (`beside`), and the window offers its timing (no delete: that is the engine's, for its own files).
      // With the engine's own Hebrew file beside it, the two chips are told apart: the ending of the one not listed, and
      // which one a copy for the phone takes.
      ...(() => {
        const LONG = '/data/Movies/Cove Line (2026)/Cove Line.Hebrew.srt';
        const long = { ...file(), path: LONG, beside: true, code2: 'he' };
        const status = { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false }, { code2: 'en', name: 'English', path: null, forced: false, hi: false }], missing: [], beside: [{ code2: 'he', path: LONG }], phonePlays: [LONG] };
        const steps = [{ click: 'detail.findSubtitles' }, { click: 'subs.timing.open', in: '[data-beside]' }, { wait: 400 }];
        const common = { route: '/movies/7', fullPage: false, steps };
        return [
          {
            ...common,
            name: 'movie/timing-beside',
            description: 'Two Hebrew files: the engine’s own and one that came with the download as "….Hebrew.srt" (not listed by the engine). The second chip shows its ending and "for the phone", has Timing and no delete; its timing is open',
            overrides: { '/api/subtitles/movie/7': status, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/movie/7/timing': { files: [file(), long] } },
          },
          {
            ...common,
            name: 'movie/timing-beside-disk',
            description: 'The timing of a file the engine does not list, opened while its disk did not answer: "the disk did not answer", never "the file is no longer there"',
            overrides: { '/api/subtitles/movie/7': status, '/api/subtitles/movie/7/translate': { hebrew: true, job: null }, '/api/subtitles/movie/7/timing': { files: [file()], folderRead: false } },
          },
        ];
      })(),
      base('movie/timing-unknown-noanswer', 'The timing of a subtitle file after the subtitle engine did not answer a move in time: not known', file({ known: false, why: 'no_answer', last: { what: 'unknown', ms: null, at: now } })),
      base('movie/timing-unknown-gone', 'The timing of a subtitle file that changed in the middle of its re-time: not known', file({ known: false, why: 'gone', last: { what: 'gone', ms: null, at: now } })),
      base('movie/timing-gaveup', 'The timing of a subtitle file whose re-time was not seen to end', file({ known: false, why: 'gaveup', last: { what: 'gaveUp', ms: null, at: now } })),
      base('movie/timing-under-tenth', 'The timing of a subtitle file 0.04 s from where it began: at its original timing, no "back"', file({ total: 40 })),
      after('movie/timing-noanswer', 'A step whose connection was cut on its way: "no answer from home", and the file read again', file(), drop()),
      after('movie/timing-tunnel-cut', 'A step whose answer the tunnel cut after 100 s (a bare 524): "no answer from home", never "the engine did not move the file"', file(), reply(524, 'error code: 524')),
      after('movie/timing-changed', 'A tap made from a count that began again (CineHarbor restarted in the middle of a move): it says so, nothing moved', file(), reply(409, { error: 'changed', words: null, timing: file({ origin: 2, known: false, why: 'restart', last: { what: 'unknown', ms: null, at: now } }) })),
      {
        ...base('movie/timing-oldcore', 'The timing opened against a Core from before (no such route): "not available", never "the engine did not move the file"', file(), { '/api/subtitles/movie/7/timing': reply(404, { error: 'not_found' }) }),
      },
      {
        ...base('movie/timing-two-he', 'A Hebrew and an English file: the Hebrew one opened, named at the top, its Timing link shown as selected', file(), { '/api/subtitles/movie/7': two, '/api/subtitles/movie/7/timing': { files: [file(), file({ path: EN })] } }),
        steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.timing.open', in: '[data-sub="he"]' }, { wait: 400 }],
      },
      {
        ...base('movie/timing-two-en', 'A Hebrew and an English file: the English one opened, named at the top, its Timing link shown as selected', file({ path: EN, total: -500 }), { '/api/subtitles/movie/7': two, '/api/subtitles/movie/7/timing': { files: [file(), file({ path: EN, total: -500 })] } }),
        steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.timing.open', in: '[data-sub="en"]' }, { wait: 400 }],
      },
      {
        name: 'movie/timing-refused-retiming',
        description: 'Translate refused while the title\'s Hebrew file is being re-timed to the sound: its own sentence, in the window\'s usual place',
        route: '/movies/7',
        fullPage: false,
        overrides: {
          '/api/subtitles/movie/7': { present: [{ code2: 'he', name: 'Hebrew', path: HE, forced: false, hi: false, file_size: 600 }, { code2: 'en', name: 'English', path: EN, forced: false, hi: false }], missing: [] },
          '/api/subtitles/movie/7/translate': { hebrew: false, job: null },
          'POST /api/subtitles/movie/7/translate': reply(409, { error: 'retiming' }),
        },
        steps: [{ click: 'detail.findSubtitles' }, { click: 'subs.translate' }, { waitFor: 'subs.timing.errRetimingThis' }],
      },
      base('movie/timing-none', 'The timing of a subtitle file opened under its row: nothing moved', file()),
      base('movie/timing-earlier', 'The timing of a subtitle file moved 1.5 s earlier, with "back to the original timing"', file({ total: -1500, last: { what: 'moved', ms: null, at: now } })),
      base('movie/timing-later', 'The timing of a subtitle file moved 1.0 s later', file({ total: 1000 })),
      base('movie/timing-unknown', 'The timing of a subtitle file after CineHarbor restarted in the middle of a move: not known', file({ known: false, why: 'restart', last: { what: 'unknown', ms: null, at: now } })),
      base('movie/timing-retiming', 'The timing of a subtitle file while it is re-timed to the sound (40%)', file({ act: 'retime', progress: 40, by: 'hand' })),
      base('movie/timing-retimed-earlier', 'Re-timed to the sound: moved 1.2 s earlier', file({ total: -1234, last: { what: 'retimed', ms: -1234, at: now } })),
      base('movie/timing-retimed-later', 'Re-timed to the sound: moved 0.8 s later', file({ total: 800, last: { what: 'retimed', ms: 800, at: now } })),
      base('movie/timing-retimed-same', 'Re-timed to the sound: it was already in time', file({ total: 40, last: { what: 'same', ms: 40, at: now } })),
      base('movie/timing-retimed-noresult', 'The re-timing gave no result', file({ last: { what: 'noResult', ms: null, at: now } })),
      base('movie/timing-retimed-unknown', 'Re-timed to the sound, how far not known (the engine changed the speed)', file({ known: false, why: 'retime', last: { what: 'unknown', ms: null, at: now } })),
      refusal('watching', 409),
      refusal('translating', 409),
      refusal('busy', 409),
      refusal('retime_busy', 409),
      refusal('gone', 404),
      refusal('refused', 502, { words: '409: Unable to take action on subtitles file. Check logs.' }),
      refusal('subtitles_paused_held', 503),
      {
        ...base('movie/timing-translated-owed', 'The subtitles window after a translation: "Translated", and the re-time to the sound waiting its turn', file(), { '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'owed', end: null, ms: null, progress: null } } }),
        overrides: { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'owed', end: null, ms: null, progress: null } } },
        steps: [{ click: 'detail.findSubtitles' }, { waitFor: 'subs.timing.retimeOwed' }],
      },
      {
        ...base('movie/timing-translated-done', 'The subtitles window after a translation: "Translated", and the re-time to the sound done (moved 1.1 s earlier)', file(), { '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'done', end: 'retimed', ms: -1100, progress: null } } }),
        overrides: { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'done', end: 'retimed', ms: -1100, progress: null } } },
        steps: [{ click: 'detail.findSubtitles' }, { wait: 800 }],
      },
      {
        ...base('movie/timing-translated-gaveup', 'The subtitles window after a translation whose re-time to the sound was not seen to end: never said as done', file(), { '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'done', end: 'gaveUp', ms: null, progress: null } } }),
        overrides: { '/api/subtitles/movie/7': subs, '/api/subtitles/movie/7/translate': { hebrew: true, job: null, retime: { state: 'done', end: 'gaveUp', ms: null, progress: null } } },
        steps: [{ click: 'detail.findSubtitles' }, { waitFor: 'subs.timing.retimeGaveUp' }],
      },
    ];
  })(),
];
