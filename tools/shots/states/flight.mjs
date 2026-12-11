// Offline copies for a flight (web/src/components/FlightButton.tsx, web/src/pages/FlightPage.tsx; Core:
// core/src/offline/offline.ts): "Take on a flight" on a film's and a show's page, the "On the phone" page in its
// phases, and Home's row while anything is on its way. Inside an app that keeps copies (app: { offline: true });
// in a browser, one line that it needs the app. Made-up titles only (fixtures/library.mjs).
import { MOVIES, SHOWS } from '../fixtures/library.mjs';
import { poster } from '../fixtures/art.mjs';

const FILM = MOVIES[0];
const SHOW = SHOWS[0];
const MIN = 60;
const APP = { offline: true, free: 41e9 };

/** The film in Plex (GET /api/offline/choices?kind=movie…, routes/offline.ts). */
const filmChoice = { known: true, items: [{ kind: 'movie', ratingKey: '5101', title: FILM.title, durationSec: 118 * MIN, watched: false }] };
/** The show's episodes in Plex: season 1 watched, season 2 watched up to episode 3, season 3 not yet. */
const showChoice = {
  known: true,
  items: [1, 2, 3].flatMap((s) =>
    Array.from({ length: 8 }, (_, i) => ({
      kind: 'episode',
      ratingKey: `6${s}${String(i + 1).padStart(2, '0')}`,
      title: [`The Long Watch`, `Fog Bell`, `Salt and Iron`, `Low Tide`, `The Keeper's Log`, `Signal Fire`, `North Light`, `Last Lamp`][i],
      season: s,
      episode: i + 1,
      durationSec: (48 + (i % 3) * 4) * MIN,
      watched: s === 1 || (s === 2 && i < 3),
    })),
  ),
};

/** One item of the phone's list as Core sends it (GET /api/offline): with its page once Core found the title. */
const item = (now, o) => ({
  page: o.kind === 'movie' ? `/movies/${FILM.id}` : `/tv/${SHOW.id}?season=${o.season}&episode=${o.episode}`,
  kind: 'episode',
  showTitle: SHOW.title,
  durationSec: 52 * MIN,
  posterUrl: poster(o.kind === 'movie' ? FILM.title : SHOW.title),
  progress: 0,
  deviceId: 'stand-in-phone-0001',
  askedAt: now - 3600e3,
  subtitles: [{ lang: 'he', url: '/api/offline/x/sub/he.srt' }],
  ...o,
});
const list = (now, items, ssd = { connected: true, freeBytes: 812e9 }) => ({ ssd, device: { id: 'stand-in-phone-0001' }, items: items(now) });
const onTheWay = (now) => [
  item(now, { id: 'a1', ratingKey: '6204', title: 'Low Tide', season: 2, episode: 4, phase: 'preparing', progress: 0.4 }),
  item(now, { id: 'a2', ratingKey: '6205', title: "The Keeper's Log", season: 2, episode: 5, phase: 'asked', held: 'viewing' }),
  item(now, { id: 'a3', ratingKey: '6203', title: 'Salt and Iron', season: 2, episode: 3, phase: 'prepared', sizeBytes: 0.69e9, preparedAt: now - 600e3 }),
  item(now, { id: 'a4', ratingKey: '6202', title: 'Fog Bell', season: 2, episode: 2, phase: 'on_device', sizeBytes: 0.64e9, onDeviceAt: now - 900e3 }),
  item(now, { id: 'a5', kind: 'movie', ratingKey: '5101', title: FILM.title, showTitle: undefined, durationSec: 118 * MIN, phase: 'watched', sizeBytes: 1.57e9, onDeviceAt: now - 86400e3, watchedAt: now - 7200e3 }),
  item(now, { id: 'a6', ratingKey: '6201', title: 'The Long Watch', season: 2, episode: 1, phase: 'failed', why: 'plex_failed', page: undefined }),
];
const allThere = (now) => [
  item(now, { id: 'b1', ratingKey: '6204', title: 'Low Tide', season: 2, episode: 4, phase: 'on_device', sizeBytes: 0.69e9, onDeviceAt: now - 600e3 }),
  item(now, { id: 'b2', ratingKey: '6205', title: "The Keeper's Log", season: 2, episode: 5, phase: 'on_device', sizeBytes: 0.64e9, onDeviceAt: now - 500e3 }),
  item(now, { id: 'b3', kind: 'movie', ratingKey: '5101', title: FILM.title, showTitle: undefined, durationSec: 118 * MIN, phase: 'on_device', sizeBytes: 1.57e9, onDeviceAt: now - 400e3 }),
];
const ssdAway = (now) => [
  item(now, { id: 'c1', ratingKey: '6204', title: 'Low Tide', season: 2, episode: 4, phase: 'asked', held: 'ssd_missing' }),
  item(now, { id: 'c2', ratingKey: '6205', title: "The Keeper's Log", season: 2, episode: 5, phase: 'asked', held: 'ssd_missing' }),
];

const take = [{ click: 'flight.take' }, { wait: 900 }];

export default [
  {
    name: 'flight/needs-app',
    description: 'A film\'s page in a browser (not the app): under the Watch button, one quiet line that taking it on a flight needs the CineHarbor app',
    route: `/movies/${FILM.id}`,
    overrides: {},
  },
  {
    name: 'flight/movie-sheet',
    description: 'Inside the app, "Take on a flight" tapped on a film\'s page: the film with its size (about 1.6 GB), the phone\'s free room, Wi-Fi only, the button, and "Also in Plex\'s app"',
    route: `/movies/${FILM.id}`,
    app: APP,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline/choices': filmChoice, '/api/offline': list(now, () => []) }),
    steps: take,
  },
  {
    name: 'flight/show-sheet',
    description: 'Inside the app, "Take on a flight" on a show\'s page: "The next 5 not watched" (from season 2 episode 4, after the last one watched), each with its size, and what they take of the phone\'s 41 GB',
    route: `/tv/${SHOW.id}`,
    app: APP,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline/choices': showChoice, '/api/offline': list(now, () => []) }),
    steps: take,
  },
  {
    name: 'flight/show-sheet-season',
    description: 'The same sheet with "A whole season": the seasons as buttons, season 2 chosen (its first episode not watched), one already on the phone list',
    route: `/tv/${SHOW.id}`,
    app: APP,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline/choices': showChoice, '/api/offline': list(now, (n) => [item(n, { id: 'z', ratingKey: '6204', title: 'Low Tide', season: 2, episode: 4, phase: 'on_device', sizeBytes: 0.69e9 })]) }),
    steps: [...take, { click: 'flight.season' }, { wait: 300 }],
  },
  {
    name: 'flight/show-sheet-no-room',
    description: 'The phone has only 3 GB free: the line says there is not room (and the 2 GB kept spare), and the button is off',
    route: `/tv/${SHOW.id}`,
    app: { offline: true, free: 3e9 },
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline/choices': showChoice, '/api/offline': list(now, () => []) }),
    steps: take,
  },
  {
    name: 'flight/page',
    description: '"On the phone" with one item in each phase: being prepared 40%, waiting while somebody watches, waiting for Wi-Fi, on the phone, watched, and one that failed with Try again; the summary on top',
    route: '/offline',
    app: APP,
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
  },
  {
    name: 'flight/page-copying',
    description: 'App 1.9.1 copying "Salt and Iron" now: its line says "Copying to the phone 40%", and the summary "Copying to the phone now…"',
    route: '/offline',
    app: { ...APP, status: { running: true, item: 'a3', share: 0.4, last: { ago: 600, end: 'nothing_to_copy' } } },
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
    steps: [{ wait: 2500 }],
  },
  {
    name: 'flight/page-last-try-failed',
    description: 'App 1.9.1, the last copy try 10 minutes ago failed: "The last copy try at <time>: the Mac did not answer. The phone tries again in a few minutes."',
    route: '/offline',
    app: { ...APP, status: { running: false, last: { ago: 600, end: 'list_failed' } } },
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
    steps: [{ wait: 2500 }],
  },
  {
    name: 'flight/page-plex-asked',
    description: '"Also in Plex\'s app" tapped and taken: the truth (nothing goes to the phone by itself; tap Download in Plex\'s app) and "Open in Plex\'s app"',
    route: '/offline',
    app: APP,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline': list(now, allThere), 'POST /api/offline/plex': { ok: true, pass: true } }),
    steps: [{ click: 'flight.plexAlso' }, { wait: 900 }],
  },
  {
    name: 'flight/page-ready',
    description: '"On the phone" when everything asked is on it: "Ready for the flight" in green, the room taken on the phone',
    route: '/offline',
    app: APP,
    overrides: ({ now }) => ({ '/api/offline': list(now, allThere) }),
  },
  {
    name: 'flight/page-ssd-away',
    description: 'The fast disk is not connected to the Mac: the summary says so in amber, and each waiting item says why it waits',
    route: '/offline',
    app: APP,
    overrides: ({ now }) => ({ '/api/offline': list(now, ssdAway, { connected: false, freeBytes: null }) }),
  },
  {
    name: 'flight/page-empty',
    description: '"On the phone" with nothing on it yet: one line saying where to tap',
    route: '/offline',
    app: APP,
    overrides: ({ now }) => ({ '/api/offline': list(now, () => []) }),
  },
  {
    name: 'flight/page-play',
    description: 'App 1.9.3, everything on the phone: each item has ▶ Play (the app\'s offline player on that copy, not its list), its subtitles ("Subtitles: Hebrew, English"), and the film "New subtitles: Hebrew. The phone takes them by itself" (a Hebrew file that came after the copy)',
    route: '/offline',
    app: { ...APP, v193: true },
    overrides: ({ now }) => ({
      '/api/offline': list(now, (n) =>
        allThere(n).map((x) =>
          x.kind === 'movie'
            ? { ...x, subtitles: [{ lang: 'en', url: '/api/offline/b3/sub/en.srt', version: 'i1', at: n - 500e3 }, { lang: 'he', url: '/api/offline/b3/sub/he.srt', version: 'f2', at: n - 60e3 }] }
            : { ...x, subtitles: [{ lang: 'he', url: `/api/offline/${x.id}/sub/he.srt`, version: 'f1', at: n - 3600e3 }, { lang: 'en', url: `/api/offline/${x.id}/sub/en.srt`, version: 'i1', at: n - 3600e3 }] },
        ),
      ),
    }),
    steps: [{ wait: 500 }],
  },
  {
    name: 'flight/page-subs-reading',
    description: 'The film\'s subtitles inside are pictures only: its row says "No subtitles" and that the English ones are being read from the pictures, then translated into Hebrew; an episode whose English was read says its Hebrew is being translated; another whose translation key is missing says so in amber (docs 11.28 F16)',
    route: '/offline',
    app: { ...APP, v193: true },
    overrides: ({ now }) => ({
      '/api/offline': list(now, (n) =>
        allThere(n).map((x) =>
          x.kind === 'movie'
            ? { ...x, subtitles: [], subsComing: [{ lang: 'he', state: 'reading' }, { lang: 'en', state: 'reading' }] }
            : x.id === 'b1'
              ? { ...x, subtitles: [{ lang: 'en', url: '/api/offline/b1/sub/en.srt', version: 'f1', at: n - 60e3 }], subsComing: [{ lang: 'he', state: 'translating' }] }
              : { ...x, subtitles: [{ lang: 'en', url: '/api/offline/b2/sub/en.srt', version: 'f1', at: n - 60e3 }], subsComing: [{ lang: 'he', state: 'failed', why: 'no_key' }] },
        ),
      ),
    }),
    steps: [{ wait: 500 }],
  },
  {
    name: 'flight/page-subs-reading-he',
    description: 'The film\'s Hebrew subtitles inside are pictures only and it has no English pictures: its row says its Hebrew subtitles are being read from the film\'s pictures (no translation); an episode whose Hebrew reading failed says so in amber (docs 11.28 F16, 9.27 K20)',
    route: '/offline',
    app: { ...APP, v193: true },
    overrides: ({ now }) => ({
      '/api/offline': list(now, (n) =>
        allThere(n).map((x) =>
          x.kind === 'movie'
            ? { ...x, subtitles: [], subsComing: [{ lang: 'he', state: 'reading', from: 'pictures' }] }
            : x.id === 'b1'
              ? { ...x, subtitles: [{ lang: 'en', url: '/api/offline/b1/sub/en.srt', version: 'f1', at: n - 60e3 }], subsComing: [{ lang: 'he', state: 'failed', why: 'reader_broken', from: 'pictures' }] }
              : x,
        ),
      ),
    }),
    steps: [{ wait: 500 }],
  },
  {
    name: 'flight/page-mobile',
    description: 'App 1.9.3 on mobile data: "Salt and Iron" is ready on the Mac and waits for Wi-Fi, with the button "Copy on mobile data (690 MB of your data plan)" (no dialog: the warning is on the button); the others as before',
    route: '/offline',
    app: { ...APP, v193: true, net: 'cellular' },
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
    steps: [{ wait: 2500 }],
  },
  {
    name: 'flight/page-mobile-allowed',
    description: 'After the tap: "Allowed on mobile data: it copies now, never while roaming." with Stop on the row',
    route: '/offline',
    app: { ...APP, v193: true, net: 'cellular', allowed: ['a3'] },
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
    steps: [{ wait: 2500 }],
  },
  {
    name: 'flight/movie-play',
    description: 'App 1.9.3, a film\'s page whose copy is on the phone: "▶ Play the copy on the phone" beside "Take on a flight"',
    route: `/movies/${FILM.id}`,
    app: { ...APP, v193: true },
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline': list(now, (n) => [item(n, { id: 'm1', kind: 'movie', ratingKey: '5101', tmdbId: FILM.tmdbId, title: FILM.title, showTitle: undefined, phase: 'on_device', sizeBytes: 1.57e9, onDeviceAt: n - 400e3 })]) }),
    steps: [{ wait: 700 }],
  },
  {
    name: 'flight/show-play',
    description: 'App 1.9.3, a show\'s page with episodes on the phone: "▶ Play the copy on the phone S02E04" (the first one on the phone not watched)',
    route: `/tv/${SHOW.id}`,
    app: { ...APP, v193: true },
    fullPage: false,
    overrides: ({ now }) => ({ '/api/offline': list(now, allThere) }),
    steps: [{ wait: 700 }],
  },
  {
    name: 'flight/page-open-title',
    description: 'A tap on an item\'s title ("Low Tide", S02E04) opens the show\'s own page at season 2, episode 4 (search subtitles there; they reach the phone by themselves). On "On the phone" the poster and the title of each item are links; the failed one, whose page Core does not know, stays plain text',
    route: '/offline',
    app: { ...APP, v193: true },
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
    steps: [{ wait: 700 }, { clickText: 'Low Tide' }, { wait: 1200 }],
  },
  {
    name: 'flight/home-row',
    description: "Home inside the app while copies are on their way: the row \"4 on their way to the phone · Being prepared on the Mac 40%\", to the page",
    route: '/',
    app: APP,
    overrides: ({ now }) => ({ '/api/offline': list(now, onTheWay) }),
  },
];
