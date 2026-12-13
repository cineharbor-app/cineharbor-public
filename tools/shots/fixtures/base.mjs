// The base answers: a calm, fully set-up install. The library has a few movies and shows, nothing is
// downloading, the engines are ready, Plex is connected, two TVs, a private site's account (when the build has one) is connected,
// no warnings.
// It answers every GET the pages make when they load; a state overrides only what differs.
// Shapes follow web/src/api.ts, the components' own types and the routes in core/src/routes (and
// core/src/server.ts for /api/quiet-all, /api/backup, /api/downloads/*, /api/diagnostics/*).
import { poster, still } from './art.mjs';
import { GB, MOVIES, SHOWS, movieDetail, movieList, showDetail, showList } from './library.mjs';
import { siteHealth, siteHome, siteIndexers, siteSettings } from './sites.mjs';

export const VERSION = '0.9.227';

// Films in Chinese (Mandarin "zh" and Cantonese "cn") are not downloaded automatically; no language for shows.
export const rules = {
  movies: { enabled: true, minImdbRating: 6.5, minImdbVotes: 5000, excludedGenres: [27], excludedLanguages: ['zh', 'cn'], lookbackDays: 30 },
  tv: { enabled: true, minImdbRating: 7.5, minImdbVotes: 3000, excludedGenres: [], excludedLanguages: [], networks: [213], lookbackDays: 60 },
};

/**
 * "Not downloaded" (GET /api/skipped?kind=movie, `view` in core/src/routes/discovery.ts): made-up films skipped
 * for their original language, one of them for a low rating too, one for a genre only. Not in the base answers
 * (they stay an empty list, which the driving tests build on): the state bar/skipped shows them.
 */
const skippedFilm = (id, title, titleHe, originalLanguage, reasons, o = {}) => ({
  id, kind: 'movie', tmdbId: 900000 + id, imdbId: `tt98${id}`, tvdbId: null, title, titleHe, year: 2026,
  overview: null, overviewHe: null, posterPath: null, backdropPath: null, genres: [{ id: 18, name: 'Drama' }], networks: [],
  originalLanguage, releaseDate: '2026-10-20', popularity: 40, imdbRating: 7.2, imdbVotes: 8200, decision: 'skip', reasons,
  status: 'new', addedBy: null, error: null, firstSeen: '2026-10-21 08:00:00', updatedAt: '2026-11-12 08:00:00',
  poster: poster(title), backdrop: null, imdbUrl: `https://www.imdb.com/title/tt98${id}/`, ...o,
});
export const skippedFilms = [
  skippedFilm(41, 'The Jade Ferry', 'מעבורת הירקן', 'zh', [{ code: 'language_excluded', language: 'zh' }]),
  skippedFilm(42, 'Harbour Lanterns', 'פנסי הנמל', 'cn', [{ code: 'language_excluded', language: 'cn' }, { code: 'rating_below', rating: 6.1, min: 6.5 }], { imdbRating: 6.1 }),
  skippedFilm(43, 'The Cellar Door', 'דלת המרתף', 'en', [{ code: 'genre_excluded', genre: 'Horror', genreId: 27 }], { genres: [{ id: 27, name: 'Horror' }] }),
];

export const settings = (lang) => ({
  setupComplete: true,
  autoDiagnostics: true,
  // The app takes its language from here (web/src/App.tsx applyLanguage).
  language: lang,
  contentLanguage: lang,
  libraryRoot: '/Volumes/Library Disk/CineHarbor',
  vpn: { provider: 'nordvpn', serverCountries: 'Switzerland' },
  devices: ['appletv'],
  rules,
});

export const TVS = [
  { id: 'lg:1', name: 'Living room TV', kind: 'lg', model: 'OLED65', ip: '192.168.1.37', open: true, paired: true, canWake: true },
  { id: 'lg:2', name: 'חדר שינה', kind: 'lg', model: 'LED43', ip: '192.168.1.52', open: false, paired: true, canWake: true },
];

/**
 * The same TVs after Core learned what each plays (tv/av1lesson.ts; `av1` in GET /api/tvs): the first does not play
 * AV1 as it is, the second does.
 */
export const TVS_AV1 = [{ ...TVS[0], av1: 'no' }, { ...TVS[1], av1: 'yes' }];
/** The check before a play (POST /api/tvs/play-check, tv/playcheck.ts) for a title whose only version is AV1. */
export const playCheckAv1 = () => ({ tvs: [{ tv: 'lg:1', plays: 'no' }, { tv: 'lg:2', plays: 'yes' }], av1: true, other: false });

/**
 * The Apple TVs of Settings → TVs (GET /api/appletvs, core/src/tv/appletv/pairing.ts `list`). The names are made
 * up; a box's id is a mark that means something to one Mac only (12 hex letters). `now` is Core's clock: the
 * countdown of a code runs from it.
 */
export const APPLE_TV = (o = {}) => ({ id: '3f9a12c07b55', name: 'Den Apple TV', model: 'AppleTV14,1', kind: { name: 'Apple TV 4K (3rd generation)', year: 2022 }, found: true, canPair: 'yes', paired: false, pairedAt: null, check: null, pairing: null, last: null, ...o });
export const APPLE_TV_2 = (o = {}) => APPLE_TV({ id: 'a04c7e19d2f8', name: 'Study Apple TV', model: 'AppleTV11,1', kind: { name: 'Apple TV 4K (2nd generation)', year: 2021 }, ...o });
/** GET /api/screen (core/src/routes/screenpath.ts): the paths, switchers, LG TVs and last walks; made-up names only. */
export const screen = (o = {}) => ({ paths: {}, switchers: [], players: [], tvs: [{ id: 'uuid:lg-living', name: 'Living room TV' }, { id: 'uuid:lg-bedroom', name: 'Bedroom TV' }], walks: {}, ...o });
/** GET /api/selftest: the screens (each TV with the players connected to it), the films, the run now, the last runs. */
export const selfTestView = (o = {}) => ({
  screens: [
    { id: 'lg-uuid:lg-living', kind: 'lg_tv', name: 'Living room TV', noPath: false, ways: [{ device: 'lg-uuid:lg-living', kind: 'lg_tv', way: 'lg_plex', name: 'Living room TV' }] },
    { id: 'cast-c0ffee012345', kind: 'cast_tv', name: 'Google TV Streamer', noPath: true, ways: [{ device: 'cast-c0ffee012345', kind: 'cast_tv', way: 'cast', name: 'Google TV Streamer' }] },
  ],
  films: [
    { key: '27001', title: 'A Short Walk', minutes: 14, fresh: true },
    { key: '27002', title: 'Night Ferry', minutes: 22, fresh: false },
  ],
  title: { key: '27001', title: 'A Short Walk', minutes: 14, fresh: true },
  chosen: false,
  running: null,
  lasts: {},
  ...o,
});
export const SWITCHER = { id: '5a1b2c3d4e5f', name: 'Living room switcher', kind: 'manual', ports: 8, wired: false, tv: 'uuid:lg-living', input: 'HDMI_4', inputLabel: 'HDMI 4', portNames: { 1: { name: 'Google TV Streamer', device: 'cast-c0ffee012345' }, 2: { name: 'Apple TV' }, 5: { name: 'PlayStation' } } };
/** One Apple TV as GET /api/airplay says it (core/src/tv/airplay/manager.ts `view`): not set up, nothing going on. */
export const airView = (o = {}) => ({ name: 'Den Apple TV', paired: null, phase: null, since: null, code: false, until: null, how: null, positionSec: null, durationSec: null, paused: false, last: null, lastPair: null, ...o });
/** One TV with Google Cast as GET /api/cast says it (core/src/tv/cast/manager.ts `view`, with its name). */
export const castView = (o = {}) => ({ name: 'Made-Up Den TV', model: 'Google TV Streamer', phase: null, since: null, how: null, positionSec: null, durationSec: null, paused: false, last: null, ...o });
export const appleTvs = (now, boxes = [], o = {}) => ({ looking: false, lookedAt: now - 20_000, look: boxes.length ? 'ok' : 'none', boxes, pairing: null, now, ...o });

/** The library disk most states show (GET /api/library-disks). */
export const mainDisk = (o = {}) => ({
  slug: 'main', name: 'Library Disk', root: '/Volumes/Library Disk/CineHarbor', main: true, mounted: true, fsType: 'apfs',
  sizeBytes: 16e12, freeBytes: 6.2e12, hardlinks: true, movies: 412, shows: 61, itemsBytes: 9.1e12, ...o,
});
export const disks = (o = {}) => ({ disks: [mainDisk()], candidates: [], newItemsDisk: 'main', moves: [], disconnected: null, ...o });

/**
 * Viewing mode (GET /api/viewing, core/src/routes/viewing.ts): nobody watches, nothing waits. `o` for a state's
 * own answer; `watching(now)` is somebody watching for 40 minutes with the default speeds in force.
 * `waitingFor` is why the waiting list starts nothing now (the runner's own answer): 'stop_everything', 'switch'
 * or 'disconnected' first (also while somebody watches); then 'viewing' while the viewing holds jobs (its first
 * six hours); 'move' when every entry left is a cleanup and titles are moving between disks; else null, nothing
 * in the way. A line says what it waits for itself, whatever holds the list: a cleanup that waits for a move
 * between disks carries `waitsFor: 'move'`, and a move held behind a cleanup from the list (one that is still
 * "starting" on the done list) carries `waitsFor: 'cleanup'`.
 */
export const viewing = (o = {}) => ({
  enabled: true, up: 512000, down: 2097152, state: 'nobody', since: null, seenAt: null, slowed: false,
  upInForce: null, downInForce: null, restoring: false, waitingFor: null, waiting: [], done: [], ...o,
});
export const watching = (now, o = {}) =>
  viewing({ state: 'watching', since: new Date(now - 40 * 60e3).toISOString(), seenAt: new Date(now - 10e3).toISOString(), slowed: true, upInForce: 512000, downInForce: 2097152, waitingFor: 'viewing', ...o });

export const moveIdle = () => ({ phase: 'idle', current: { name: 'Library Disk', mount: '/Volumes/Library Disk', fsType: 'apfs', usedBytes: 9.1e12, hardlinks: true }, targets: [] });

export const healthCalm = () => [
  { id: 'engines', level: 'ok' },
  { id: 'vpn', level: 'ok', params: { country: 'Switzerland' } },
  { id: 'port', level: 'ok', params: { port: 51413 } },
  { id: 'disk', level: 'ok', params: { gb: 6200 } },
  ...siteHealth(),
];

export const updateStatus = (now, o = {}) => ({
  enabled: true, current: VERSION, latest: VERSION, available: false, notes: null, changes: null, state: 'idle', error: null,
  lastCheck: new Date(now - 3600e3).toISOString(), autoUpdate: true, channel: 'stable', rolledBack: null, ...o,
});

/** "Recently watched" (GET /api/plex/history, core/src/plex/history.ts). */
export function history(now) {
  const at = (min) => new Date(now - min * 60e3).toISOString();
  const [keepers, kibbutz] = SHOWS;
  const [salt, ferry] = MOVIES;
  return [
    { key: '5001', kind: 'episode', title: keepers.title, episode: 'S03E04 · Low Water', device: 'Living room TV', progress: 64, finished: false, offsetMs: 33 * 60e3 + 17e3, playingOn: null, href: `/tv/${keepers.id}`, thumb: still(keepers.title), at: at(35) },
    { key: '5002', kind: 'movie', title: salt.title, episode: null, device: 'Phone', progress: 100, finished: true, offsetMs: null, playingOn: null, href: `/movies/${salt.id}`, thumb: still(salt.title), at: at(60 * 20) },
    { key: '5003', kind: 'episode', title: kibbutz.titleHe, episode: 'S01E08 · ערב שבת', device: 'חדר שינה', progress: 100, finished: true, offsetMs: null, playingOn: null, href: `/tv/${kibbutz.id}`, thumb: still(kibbutz.title), at: at(60 * 26) },
    { key: '5004', kind: 'movie', title: ferry.title, episode: null, device: 'Plex Web', progress: 12, finished: false, offsetMs: 14 * 60e3 + 31e3, playingOn: null, href: `/movies/${ferry.id}`, thumb: null, at: at(60 * 24 * 3) },
  ];
}

/** GET /api/stack/host as Core answers it (core/src/server.ts): Docker Desktop chosen and open, nothing to move. */
export function engineHost(now, o = {}) {
  return {
    chosen: 'docker-desktop',
    hosts: [{ id: 'docker-desktop', name: 'Docker Desktop', installed: true, running: true }],
    switch: null,
    working: false,
    leaving: null,
    other: null,
    install: null,
    ...o,
  };
}

/** The same for a Mac whose engines still run on OrbStack (core/src/stack/hostswitch.ts `leaving`): its move to Docker Desktop. */
export function engineHostLeaving(now, leaving, o = {}) {
  return engineHost(now, {
    chosen: 'orbstack',
    hosts: [
      { id: 'orbstack', name: 'OrbStack', installed: true, running: true },
      { id: 'docker-desktop', name: 'Docker Desktop', installed: leaving.state !== 'install', running: false },
    ],
    leaving,
    other: { at: now - 120e3, host: 'docker-desktop', installed: leaving.state !== 'install', running: false },
    ...o,
  });
}

export function baseFixtures({ lang, now }) {
  const iso = (ms) => new Date(now + ms).toISOString();
  const s = settings(lang);
  return {
    // --- every page: the app shell, the header badges, the mini player ---
    '/api/settings': s,
    'PATCH /api/settings': (req) => ({ ...s, ...(req.body ?? {}) }),
    '/api/version': { version: VERSION },
    '/api/update/status': updateStatus(now),
    // A build with no root of its own on the update server (the public one, a home build): no install command of its own.
    '/api/update/own-installer': { command: null },
    '/api/vpn/status': { enabled: true, connected: true, ip: '203.0.113.10', country: 'Switzerland', forwardedPort: 51413 },
    '/api/tvs/now': [],
    '/api/tvs': TVS,
    // What is known about AV1 on the TVs (core/src/routes/tv.ts): nothing, in the calm install.
    '/api/tvs/av1': { no: [], yes: 0 },
    // The Apple TVs (core/src/routes/appletv.ts): none found, in the calm install; opening Settings looks once.
    '/api/appletvs': appleTvs(now),
    'POST /api/appletvs/look': { looking: true },
    // Playing directly on an Apple TV (core/src/routes/airplay.ts): no box set up, in the calm install.
    '/api/airplay': { boxes: {} },
    // The path to the screen (core/src/routes/screenpath.ts): none set, no switcher; the LG TVs a path can lead to.
    '/api/screen': screen(),
    // Google Cast (GET /api/cast, core/src/routes/cast.ts): no TV with Google Cast at home.
    '/api/cast': { devices: {} },
    // Devices at home (core/src/tv/devices.ts): none found yet, no search under way.
    '/api/devices': { devices: [], searching: false, searchedAt: now - 30_000, failed: false, now },
    // The self-test of the ways to watch (core/src/routes/selftest.ts): the living room TV with Plex on it, never run.
    '/api/selftest': selfTestView(),
    // The card (and a title page with Apple TV buttons) asks Core for one power read: answered at once.
    'POST /api/appletvs/power': { ok: true },
    'POST /api/app/log': { ok: true },
    // The past outcomes the owner hid on the cards (core/src/routes/outcomes.ts): none, in the calm install.
    '/api/outcomes': { now, shownMs: 86_400_000, dismissed: {} },
    'POST /api/outcomes/dismiss': { ok: true },

    // --- Home ---
    '/api/health/summary': healthCalm(),
    // "I saw it" on a line of a disk sign (core/src/routes/diskhealth.ts): always ok.
    'POST /api/health/disk-sign/seen': { ok: true },
    '/api/activity': { downloadSpeed: 0, uploadSpeed: 0, items: [], engines: 'ok', sources: { movies: true, tv: true, torrents: true } },
    '/api/downloads/paused': { paused: false },
    '/api/downloads/new-only': { on: false, mode: 'all', held: [] },
    // Downloads with no source (core/src/engines/stuck.ts stuckView): none, no pass yet.
    '/api/downloads/stuck': { count: 0, rows: [], searchable: 0, left: {}, jobs: 0, slowUnder: null, lastPass: null, autoInMs: null, replaced: 0 },
    'POST /api/downloads/stuck/search': { ok: true, queued: 0, already: 0 },
    // A private site's own answers on Home (its folder, tools/shots/sites/<name>/fixtures.mjs).
    ...siteHome({ lang, now }),
    '/api/library-move': moveIdle(),
    // The move to a new Mac (core/src/server.ts /api/move-mac): never prepared, no checks after a move.
    '/api/move-mac': { prepare: { phase: 'idle', working: null }, blocked: null, after: null, handedOver: null },
    // As Core answers with nothing owed: no short break to choose (it would be the ordinary stop at once).
    '/api/quiet-all': { phase: 'idle', owing: [], working: false, reminder: true, short: { by: null } },
    '/api/viewing': viewing(),

    // --- the library ---
    '/api/library/movie': movieList(),
    '/api/library/tv': showList(),
    ...Object.fromEntries(MOVIES.map((m) => [`/api/movie/${m.id}`, movieDetail(now, m.id)])),
    ...Object.fromEntries(SHOWS.map((x) => [`/api/show/${x.id}`, showDetail(now, x.id)])),
    // No season whose files sit in the wrong episodes (core/src/engines/shiftedseasons.ts `shiftedOfShow`).
    ...Object.fromEntries(SHOWS.map((x) => [`/api/show/${x.id}/shifted`, { seasons: [], unknown: false, runs: [] }])),
    // Plex counts every show like the download program, and no episode check yet (core/src/routes/numbering.ts).
    ...Object.fromEntries(SHOWS.map((x) => [`/api/show/${x.id}/numbering`, { plex: 'read', ordering: 'aired', seasons: [], differs: false, run: null, canRestore: false }])),
    ...Object.fromEntries(SHOWS.map((x) => [`/api/show/${x.id}/episodes-check`, { check: null }])),
    '/api/episode-check/marks': { ids: [] },
    '/api/library-disks/item': { disk: 'main', moving: false, bytes: 14.2 * GB },
    // Where Plex says a title was stopped (GET /api/plex/positions): not known, as after a restart of Core.
    '/api/plex/positions': { known: false },
    '/api/plex/link': { app: 'plex://preplay/?metadataKey=%2Flibrary%2Fmetadata%2F5001', android: 'javascript:void(0)', web: 'https://app.plex.tv/desktop', key: '/library/metadata/5001', server: 'srv' },
    '/api/skipped': [],
    '/api/plex/history': history(now),

    // --- Settings ---
    '/api/vpn/locations': [{ name: 'Switzerland', code: 'CH', cities: ['Zurich', 'Geneva'] }, { name: 'Israel', code: 'IL', cities: ['Tel Aviv'] }],
    // The VPN read (core/src/vpn/stored.ts vpnRead): NordVPN with its own key stored. Never a key.
    '/api/vpn/credentials': { vpn: s.vpn, hasKey: true, hasPresharedKey: false, hasNordToken: true, keyFor: 'nordvpn', tag: 'tag-base-0001', held: [] },
    '/api/changelog': [
      { version: VERSION, date: '2026-11-08', he: ['שיפורים קטנים במסך הבית'], en: ['Small improvements on Home'] },
      { version: '0.9.226', date: '2026-11-05', he: ['תיקון בהעתקת הספרייה'], en: ['A fix for the library copy'] },
    ],
    // The engines' host (core/src/stack/hostswitch.ts GET /api/stack/host): Docker Desktop runs the engines.
    '/api/stack/host': engineHost(now),
    '/api/backup': { dir: '/Users/home/Library/Application Support/CineHarbor/backups', last: { at: iso(-86400e3), dir: 'x', files: ['cineharbor-settings.json', 'radarr.zip', 'sonarr.zip', 'prowlarr.zip'], errors: [] } },
    '/api/diagnostics/remote': { configured: true, repo: 'example/diagnostics' },
    '/api/diagnostics/auto': { enabled: true, last: iso(-7200e3) },
    '/api/diagnostics/send': { state: 'idle' },
    '/api/remote/status': { configured: true, domain: 'cineharbor.example', hostname: 'home.cineharbor.example', email: 'owner@example.com', error: null },
    '/api/telegram/status': { configured: true, bot: 'ExampleCineHarborBot', linked: true, prefs: { downloaded: true, problems: true, weekly: false, morning: true, operations: true } },
    // English sound (core/src/routes/plex.ts): the switch on, as by default, nothing set to English yet.
    '/api/plex/sound': { enabled: true, chosen: 0 },
    '/api/plex/status': {
      connected: true, reachable: true, server: 'Mac mini', errors: [],
      libraries: [
        { title: 'Movies', type: 'movie', locations: ['/Volumes/Library Disk/CineHarbor/Movies'], ours: true },
        { title: 'TV Shows', type: 'show', locations: ['/Volumes/Library Disk/CineHarbor/TV Shows'], ours: true },
      ],
    },
    '/api/app/android': { available: true, version: '2.3.1', versionCode: 231, url: 'https://example.com/app.apk' },
    '/api/app/setup': { lan: 'http://192.168.1.10:8080', remote: 'https://home.cineharbor.example' },
    '/api/discovery/status': { running: false, lastRun: iso(-5000e3), lastError: null, lastResult: { movies: 124, shows: 38, added: 3 }, ratingsUpdated: null, counts: [] },
    '/api/tmdb/key': { hasKey: true },
    // No translation asked from here (routes/subtitles.ts answers an empty list): Home shows no subtitles line.
    '/api/subtitles/translations': [],
    // Punctuation in Hebrew subtitles (routes/submarks.ts `view`): the marks on, every file marked by the last whole pass.
    '/api/subtitles/marks': { mode: 'wrap', phase: 'idle', done: null, total: null, waiting: null, last: { at: now - 3 * 3600e3, listed: 1291, files: 1284, skipped: 0, away: 0, failed: 0, later: 0 } },
    // The punctuation trial (routes/rtltrial.ts): none.
    '/api/subtitles/trial': { trial: null },
    // Every subtitle site asked (GET /api/subtitles/sites, engines/subsites.ts): the window says nothing about them.
    '/api/subtitles/sites': { sites: [{ id: 'opensubtitlescom', name: 'OpenSubtitles', state: 'ok' }, { id: 'subdl', name: 'SubDL', state: 'ok' }, { id: 'wizdom', name: 'Wizdom', state: 'ok' }, { id: 'yifysubtitles', name: 'YIFY', state: 'ok' }] },
    '/api/subtitles/accounts': { opensubtitles: true, opensubtitlesUsername: 'home-user', ktuvit: false, ktuvitEmail: '', subdl: true, subsource: false, gemini: true, geminiModel: 'gemini-2.5-flash' },
    '/api/library-size': { running: false, result: null },
    '/api/library-disks': disks(),
    '/api/library-disks/indexing': [{ name: 'Library Disk', indexing: 'off' }],
    // Disks that are plugged in and not mounted (LibraryDisks.unmounted): none in a calm install.
    '/api/library-disks/unmounted': [],
    // A Plex folder on a disk that is gone (core/src/plex/gonefolders.ts): none on a calm install.
    '/api/library-disks/plex-gone': { state: 'none' },
    // The disk erase's record and pending notes (core/src/system/diskerase.ts status()): none.
    '/api/library-disks/erase': { job: null, pending: [] },
    '/api/cleanup/space': { free: 6.2e12 },
    '/api/cleanup/suggestions': [],
    '/api/indexers': {
      configured: [
        ...siteIndexers(),
        { name: 'Public Site A', ok: true, enabled: true, disabledTill: null, lastFailure: null },
        { name: 'Public Site B', ok: true, enabled: true, disabledTill: null, lastFailure: null },
      ],
      unavailable: [],
    },
    // A private site's own answers in Settings (its folder, tools/shots/sites/<name>/fixtures.mjs).
    ...siteSettings({ lang, now }),
    '/api/stack/status': {
      phase: 'ready', message: '', error: null, log: [], dockerInstalled: true, dockerRunning: true, holds: [],
      containers: ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'prowlarr', 'bazarr'].map((service) => ({ service, state: 'running', health: service === 'gluetun' ? 'healthy' : '' })),
    },

    // --- Organize (nothing scanned yet) ---
    '/api/organize/suspicious': [],
    '/api/organize/status': { phase: 'idle', progress: { done: 0, total: 0 }, message: '', error: null, gen: 1 },
    '/api/organize/roots': [{ path: '/Volumes/Library Disk/Downloads', name: 'Downloads' }],
    '/api/organize/browse': { path: '/Volumes/Library Disk', parent: '/Volumes', sameDisk: true, folders: [{ path: '/Volumes/Library Disk/Downloads', name: 'Downloads' }, { path: '/Volumes/Library Disk/Old movies', name: 'Old movies' }] },
    '/api/organize/items': [],
  };
}
