// The bar at the bottom of a phone (web/src/components/BottomBar.tsx): five items, the current one marked,
// nothing of the page under it, the mini player above it, Organize's own bar and the toast above those, and the
// "More" sheet. From 768 px up the same states show the side column, unchanged.
import { reply } from '../mocks.mjs';
import { items, status } from './organize.mjs';
import { playing } from './player.mjs';
import { skippedFilms } from '../fixtures/base.mjs';

// A review waiting for Apply (as organize/review): Organize's own bar, kept in sight at the bottom.
const review = { '/api/organize/status': status('ready'), '/api/organize/items': reply(200, items(), { 'x-organize-gen': '3' }) };
const tvPlaying = ({ now }) => ({ '/api/tvs/now': [playing(now)] });
// A review longer than the screen (the same rows six times over): Organize's own bar sticks at the bottom.
const DL = '/Volumes/Library Disk/Downloads';
const longItems = Array.from({ length: 6 }, (_, k) => items((r, i) => ({ id: k * 10 + i + 1, path: `${DL}/${k + 1}-${r.file}` }))).flat();
const longReview = { '/api/organize/status': status('ready'), '/api/organize/items': reply(200, longItems, { 'x-organize-gen': '3' }) };
// "More", then (after the sheet's first 400 ms) its language row; on a wide screen the column's language button.
const switchLanguage = [{ click: 'nav.more', only: 'phone' }, { wait: 500, only: 'phone' }, { click: 'common.language' }];

export default [
  { name: 'bar/home', description: 'Home with the bar at the bottom of a phone: Home marked, the last line of the page above the bar', route: '/', overrides: {} },
  { name: 'bar/movies', description: 'The Movies list: Movies marked in the bar', route: '/movies', overrides: {} },
  { name: 'bar/title', description: "A film's page: Movies marked in the bar (a title's page is under its list)", route: '/movies/7', overrides: {} },
  { name: 'bar/watched', description: 'The "Recently watched" page: its item, the fourth of the bar, marked', route: '/watched', overrides: {} },
  { name: 'bar/skipped', description: 'The "Not downloaded" page, a page under "More": "More" marked in the bar; films skipped for their original language (Chinese, Cantonese) and a genre', route: '/skipped', overrides: { '/api/skipped?kind=movie': skippedFilms } },
  { name: 'bar/settings', description: 'Settings, a page under "More": "More" marked in the bar', route: '/settings', overrides: {} },
  {
    name: 'bar/settings-end',
    description: "Settings scrolled to its last line, as the phone's screen shows it: the last line above the bar, nothing under it",
    route: '/settings',
    fullPage: false,
    steps: [{ scroll: 'end' }],
    overrides: {},
  },
  {
    name: 'bar/organize',
    description: 'Organize with a review waiting, as the screen shows it: Organize\'s own bar with "Apply" kept in sight above the bar',
    route: '/organize',
    fullPage: false,
    overrides: review,
  },
  {
    name: 'bar/organize-playing',
    description: 'Organize with a review waiting while something plays: from the bottom the bar, the mini player, then Organize\'s own bar with "Apply"',
    route: '/organize',
    fullPage: false,
    overrides: (ctx) => ({ ...review, ...tvPlaying(ctx) }),
  },
  {
    name: 'bar/organize-long-playing',
    description: 'Organize with a review longer than the screen while something plays: Organize\'s own bar with "Apply" stuck above the mini player, the mini player above the bar',
    route: '/organize',
    fullPage: false,
    overrides: (ctx) => ({ ...longReview, ...tvPlaying(ctx) }),
  },
  {
    name: 'bar/settings-end-playing',
    description: "Settings scrolled to its last line while something plays: the last line above the mini player, the mini player above the bar",
    route: '/settings',
    fullPage: false,
    steps: [{ scroll: 'end' }],
    overrides: tvPlaying,
  },
  {
    name: 'bar/playing-end',
    description: "Home scrolled to its last line while something plays: the mini player above the bar, the page's last line above both",
    route: '/',
    fullPage: false,
    steps: [{ scroll: 'end' }],
    overrides: tvPlaying,
  },
  {
    name: 'bar/more',
    description: '"More" open on Home: its sheet with Not downloaded, Organize, Settings and the other language, over the dimmed page',
    route: '/',
    fullPage: false,
    steps: [{ click: 'nav.more', only: 'phone' }, { wait: 500, only: 'phone' }],
    overrides: {},
  },
  {
    name: 'bar/more-on-settings',
    description: '"More" open on Settings: "More" marked in the bar, Settings marked in the sheet',
    route: '/settings',
    fullPage: false,
    steps: [{ click: 'nav.more', only: 'phone' }, { wait: 500, only: 'phone' }],
    overrides: {},
  },
  {
    name: 'bar/toast-playing',
    description: 'The language could not be saved (home refused) while something plays: the toast above the mini player, the mini player above the bar',
    route: '/',
    fullPage: false,
    steps: [...switchLanguage, { waitFor: 'common.languageFailed' }],
    overrides: (ctx) => ({ ...tvPlaying(ctx), 'PATCH /api/settings': reply(500, { error: 'internal' }) }),
  },
  {
    name: 'bar/more-on-skipped',
    description: '"More" open on Not downloaded: "More" marked in the bar, Not downloaded marked in the sheet',
    route: '/skipped',
    fullPage: false,
    steps: [{ click: 'nav.more', only: 'phone' }, { wait: 500, only: 'phone' }],
    overrides: { '/api/skipped?kind=movie': skippedFilms },
  },
];
