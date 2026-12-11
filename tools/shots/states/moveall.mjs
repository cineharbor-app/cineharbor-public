// "Move all" to another library disk, one title at a time, and "Cancel the move and bring everything back"
// (core/src/system/moveall.ts; web/src/components/MoveAllCard.tsx, DiskPlacement.tsx, ShowDetailPage.tsx). The answers
// are the shapes Core sends: GET /api/library-disks `moveAll` and `moveBackOffer` (`MoveAll.status`, `backOffer`), the
// item's `moveAll` (`MoveAll.placement`), and GET /api/plex/positions `playable` (plexPositions). Made-up titles and
// disk names only.
import { disks, mainDisk } from '../fixtures/base.mjs';
import { SHOWS, GB, showDetail } from '../fixtures/library.mjs';

const SHOW = SHOWS[0];
const second = (o = {}) =>
  mainDisk({ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor', main: false, fsType: 'apfs', sizeBytes: 8e12, freeBytes: 5.9e12, hardlinks: false, movies: 210, shows: 61, itemsBytes: 1.3e12, ...o });
const twoDisks = (o = {}) => disks({ disks: [mainDisk({ movies: 257, shows: 83 }), second()], newItemsDisk: 'main', ...o });

/** Core's own run (MoveAll.status). */
const run = (o = {}) => ({
  id: 'm1',
  mode: 'move',
  from: 'main',
  to: 'fast-ssd',
  fromName: 'Library Disk',
  toName: 'Fast SSD',
  stage: 'moving',
  paused: false,
  startedAt: Date.now() - 5 * 3600e3,
  endedAt: null,
  total: 611,
  done: 212,
  failed: 0,
  failedTitles: [],
  current: { kind: 'tv', id: SHOW.id, title: SHOW.title, phase: 'copying' },
  bytesLeft: 2.1e12,
  etaMs: 9.5 * 3600e3,
  blocked: null,
  waitingForEngine: null,
  duplicates: 0,
  duplicatesPrivate: 0,
  kept: 0,
  end: null,
  allBack: false,
  ...o,
});
const back = (o = {}) =>
  run({
    id: 'b1',
    mode: 'back',
    from: 'fast-ssd',
    to: 'main',
    fromName: 'Fast SSD',
    toName: 'Library Disk',
    total: 214,
    done: 131,
    steps: [
      { kind: 'repoint', total: 120, done: 120 },
      { kind: 'bring', total: 82, done: 11 },
      { kind: 'split', total: 12, done: 0 },
    ],
    duplicates: 3,
    duplicatesPrivate: 2,
    etaMs: 4.2 * 3600e3,
    ...o,
  });

/** Season 3 of the show while it waits in the move's queue: Plex plays every episode, whatever the engine says. */
const playable = { known: true, episodes: [], playable: [1, 2, 3, 4, 5, 6].map((e) => ({ season: 3, episode: e })) };
const place = { disk: 'main', moving: false, bytes: 62 * GB, moveAll: { n: 214, of: 611, to: 'fast-ssd', toName: 'Fast SSD', mode: 'move', now: false } };

export default [
  {
    name: 'moveall/card-moving',
    description: 'The Library disks card while Core moves everything, one title at a time: "212 of 611 moved", the title now, the time left, Pause and "Cancel the move and bring everything back"',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: run() }) },
  },
  {
    name: 'moveall/card-waits-viewing',
    description: 'The same card while somebody watches: the copy waits between files, and says why',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: run({ blocked: 'viewing' }) }) },
  },
  {
    name: 'moveall/card-paused',
    description: 'The same card paused by the owner: nothing is copied until Resume',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: run({ paused: true }) }) },
  },
  {
    name: 'moveall/card-offer',
    description: 'An older version’s move left titles on the new disk: the card offers "Cancel the move and bring everything back"',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveBackOffer: { from: 'fast-ssd', to: 'main', fromName: 'Fast SSD', toName: 'Library Disk' } }) },
  },
  {
    name: 'moveall/card-cancel-confirm',
    description: 'The question before bringing everything back: what is fixed at once and what is copied back',
    route: '/settings',
    fullPage: false,
    overrides: { '/api/library-disks': twoDisks({ moveBackOffer: { from: 'fast-ssd', to: 'main', fromName: 'Fast SSD', toName: 'Library Disk' } }) },
    steps: [{ click: 'disks.run.cancel' }, { wait: 500 }],
  },
  {
    name: 'moveall/card-stopping',
    description: 'The cancel’s first step: waiting for the engines’ own move to finish the title it copies, then it is stopped',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: back({ stage: 'stopping', total: 0, done: 0, current: null, etaMs: null, waitingForEngine: 'tv' }) }) },
  },
  {
    name: 'moveall/card-back',
    description: 'Bringing everything back: "131 of 214 back on the original disk", the title now, the time left, and the downloads caught during the move',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: back() }) },
  },
  {
    name: 'moveall/card-all-back',
    description: 'The cancel ended: everything is back, and the disk can now be removed from the library (it is not removed by itself)',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: back({ stage: 'done', done: 214, current: null, etaMs: null, end: { titlesOnNew: 0, mediaOnNew: 0, missingWithFile: 0 }, allBack: true, endedAt: Date.now() - 600e3 }), disks: [mainDisk({ movies: 467, shows: 144 }), second({ movies: 0, shows: 0, itemsBytes: 0 })] }) },
  },
  {
    name: 'moveall/card-back-left',
    description: 'The cancel ended with two titles it could not bring back: never "everything is back", how many are left, which, and Try again',
    route: '/settings',
    focus: 'disks.title',
    overrides: { '/api/library-disks': twoDisks({ moveAll: back({ stage: 'done', done: 212, failed: 2, failedTitles: ['The Lighthouse Keepers', 'Kibbutz Summer'], current: null, etaMs: null, end: { titlesOnNew: 2, mediaOnNew: 9, missingWithFile: 0 }, allBack: false, endedAt: Date.now() - 600e3 }) }) },
  },
  {
    name: 'moveall/home-line',
    description: 'Home while everything is brought back: one line with how far it is and the downloads caught',
    route: '/',
    fullPage: false,
    overrides: { '/api/library-disks/move-all': { moveAll: back(), offer: null } },
  },
  {
    name: 'moveall/show-during-move',
    description: 'A show’s page while it waits in the move’s queue: "In the library — being moved to Fast SSD (214 of 611)", and every episode Plex has keeps its Watch button, the one the engine calls downloading and the one it calls missing too',
    route: `/tv/${SHOW.id}?season=3&episode=5`,
    fullPage: false,
    overrides: { '/api/library-disks/item': place, '/api/plex/positions': playable },
  },
  {
    name: 'moveall/show-duplicate',
    description: 'A show’s page with a second copy of an episode the owner has (a download the engine took): the Watch button stays, the download line beside it',
    route: `/tv/${SHOW.id}?season=3&episode=5`,
    fullPage: false,
    overrides: ({ now }) => ({ '/api/plex/positions': playable, [`/api/show/${SHOW.id}`]: showDetail(now, SHOW.id) }),
  },
];
