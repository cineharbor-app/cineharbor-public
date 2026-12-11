// Organize media: a review to approve, a finished run with failures, suspicious matches in the library.
import { drop, reply } from '../mocks.mjs';
import { poster } from '../fixtures/art.mjs';
import { watching } from '../fixtures/base.mjs';

const DL = '/Volumes/Library Disk/Downloads';
// Rows of the review (GET /api/organize/items, OrganizeItem in web/src/api.ts; the review number in a header).
const rows = [
  { kind: 'movie', file: 'The.Salt.Road.2024.1080p.BluRay.x264-GRP.mkv', title: 'The Salt Road', year: 2024, quality: 'Bluray-1080p', rating: 7.8, size: 14.2e9, action: 'import', reason: 'meets_rules', selected: true },
  { kind: 'tv', file: 'Kibbutz.Summer.S01E03.HEBREW.720p.HDTV.x264.mkv', title: 'קיץ בקיבוץ', year: 2020, episode: 'S01E03', quality: 'HDTV-720p', rating: 8.1, size: 1.1e9, action: 'import', reason: 'meets_rules', selected: true },
  { kind: 'movie', file: 'Paper.Lanterns.2022.720p.WEB.mkv', title: 'Paper Lanterns', year: 2022, quality: 'WEBDL-720p', rating: 6.9, size: 2.3e9, action: 'delete', reason: 'duplicate_lower_quality', selected: true },
  { kind: 'junk', file: 'sample-the.salt.road.mkv', title: null, size: 0.12e9, action: 'delete', reason: 'sample', selected: true },
  { kind: 'movie', file: 'home_video_1998.avi', title: null, size: 0.7e9, action: 'keep', reason: 'unidentified', selected: false },
];
export const items = (o = () => ({})) =>
  rows.map((r, i) => ({
    id: i + 1, kind: r.kind, path: `${DL}/${r.file}`, size: r.size, title: r.title, year: r.year ?? null, episode: r.episode ?? null, quality: r.quality ?? null,
    poster: r.title ? poster(r.title) : null, imdbRating: r.rating ?? null, imdbVotes: r.rating ? 15000 : null,
    action: r.action, reason: r.reason, selected: r.selected, status: 'pending', error: null, ...o(r, i),
  }));
const TRASH_EACCES = `EACCES: permission denied, rename '${DL}/${rows[2].file}' -> '/Volumes/Library Disk/.Trashes/501/${rows[2].file}'`;
export const status = (phase, o = {}) => ({ phase, progress: { done: 5, total: 5 }, message: '', error: null, gen: 3, ...o });

// Copies of films the library already has (GET /api/organize/items), as Core sends them (organizer.ts decide /
// doApply): the reason is always already_in_library, and such a copy is never ticked by Core. A name without
// quality comes back from Radarr as "Unknown". One film below the rating rules shares their tab, unticked.
const alreadyItems = [
  { kind: 'movie', file: 'Paper.Lanterns.2022.1080p.BluRay.x264-GRP.mkv', title: 'Paper Lanterns', year: 2022, quality: 'Bluray-1080p', size: 9.4e9, action: 'delete', selected: false },
  { kind: 'movie', file: 'Paper Lanterns (2022).mkv', title: 'Paper Lanterns', year: 2022, quality: 'Unknown', size: 4.1e9, action: 'delete', selected: false },
  { kind: 'movie', file: 'The.Salt.Road.2024.2160p.UHD.BluRay.x265-GRP.mkv', title: 'The Salt Road', year: 2024, quality: 'Bluray-2160p', size: 31.5e9, action: 'keep', selected: false },
  { kind: 'movie', file: 'Night.Ferry.2017.720p.WEB.mkv', title: 'Night Ferry', year: 2017, quality: 'WEBDL-720p', size: 1.8e9, action: 'delete', reason: 'below_rules', rating: 5.1, selected: false },
  // Ticked for import in a review made before the library had them: Apply left them where they were.
  { kind: 'movie', file: 'Harbor.Lights.2019.1080p.WEB.mkv', title: 'Harbor Lights', year: 2019, quality: 'WEBDL-1080p', size: 6.2e9, action: 'import', selected: true, status: 'error', error: 'already_in_library' },
  { kind: 'tv', file: 'Kibbutz.Summer.S01E04.HEBREW.720p.HDTV.x264.mkv', title: 'קיץ בקיבוץ', year: 2020, episode: 'S01E04', quality: 'HDTV-720p', size: 1.1e9, action: 'import', selected: true, status: 'error', error: 'already_in_library' },
].map((r, i) => ({
  id: i + 1, kind: r.kind, path: `${DL}/${r.file}`, size: r.size, title: r.title, year: r.year, episode: r.episode ?? null, quality: r.quality,
  poster: poster(r.title), imdbRating: r.rating ?? 7.4, imdbVotes: 15000, action: r.action, reason: r.reason ?? (r.action === 'import' ? 'meets_rules' : 'already_in_library'),
  selected: r.selected, status: r.status ?? 'pending', error: r.error ?? null,
}));

export default [
  {
    name: 'organize/review',
    description: 'A scan is done: files to move in, to delete and to keep, waiting for Apply',
    route: '/organize',
    overrides: { '/api/organize/status': status('ready'), '/api/organize/items': reply(200, items(), { 'x-organize-gen': '3' }) },
  },
  {
    name: 'organize/done-with-failures',
    description: 'Apply finished; two files could not be processed',
    route: '/organize',
    overrides: {
      '/api/organize/status': status('done'),
      '/api/organize/items': reply(
        200,
        // An item's error is its own move's err.message (organizer.ts doApply): a code the page words
        // (file_missing) or the system's own message. disk_missing is never an item's: see organize/stopped-disk-away.
        // Phase 'done' means nothing is pending any more (else Core keeps the review open: 'ready').
        items((r, i) => (i === 1 ? { status: 'error', error: 'file_missing' } : i === 2 ? { status: 'error', error: TRASH_EACCES } : { status: 'done' })).filter((x) => x.selected),
        { 'x-organize-gen': '3' },
      ),
    },
  },
  {
    name: 'organize/done-library-copy',
    description: 'Apply finished; a file of the review lay in a copy of a library on another disk (the old disk of a library move), so it was left alone',
    route: '/organize',
    overrides: {
      '/api/organize/status': status('done'),
      // A review made before the copy was left out of scans: Apply ends its row library_copy (organizer.ts doApply).
      '/api/organize/items': reply(
        200,
        items((r, i) => (i === 0 ? { status: 'error', error: 'library_copy', path: `/Volumes/Library Disk old/CineHarbor/Movies/The Salt Road (2024)/${r.file}` } : { status: 'done' })).filter((x) => x.selected),
        { 'x-organize-gen': '3' },
      ),
    },
  },
  {
    name: 'organize/stopped-disk-away',
    description: 'Apply stopped after the first file: a library disk is not connected; the rest waits',
    route: '/organize',
    overrides: {
      // Core checks the disks before each file; when one is away the loop stops, status.error is set and
      // the rest stays pending, so the review is open again (phase 'ready').
      '/api/organize/status': status('ready', { progress: { done: 1, total: 4 }, error: 'disk_missing' }),
      '/api/organize/items': reply(200, items((r, i) => (i === 0 ? { status: 'done' } : {})), { 'x-organize-gen': '3' }),
    },
  },
  {
    name: 'organize/already-in-library',
    description: 'Copies of films the library already has: two offered for the Trash without a tick, one kept (better); two left by Apply',
    route: '/organize',
    overrides: { '/api/organize/status': status('ready'), '/api/organize/items': reply(200, alreadyItems, { 'x-organize-gen': '3' }) },
    steps: [{ click: 'organize.tab.delete' }],
  },
  {
    name: 'organize/already-in-library-select-all',
    description: '"Select all" tapped on the Clean up tab: the low-rated film is ticked, the two copies already in CineHarbor stay unticked',
    route: '/organize',
    overrides: {
      '/api/organize/status': status('ready'),
      '/api/organize/items': reply(200, alreadyItems, { 'x-organize-gen': '3' }),
      // Core ticks the ids it is sent (routes/organize.ts); only the low-rated film's must come.
      'POST /api/organize/select': (req) => (req.body.ids.join() === '4' ? { ok: true } : reply(400, { error: `ticked ${req.body.ids.join()}` })),
    },
    steps: [{ click: 'organize.tab.delete' }, { click: 'organize.selectAll' }, { wait: 300 }],
  },
  {
    name: 'organize/suspicious',
    description: 'Library files whose name does not match the title they were filed under',
    route: '/organize',
    overrides: {
      '/api/organize/suspicious': [
        { id: 1, kind: 'movie', path: '/Volumes/Library Disk/CineHarbor/Movies/Paper Lanterns (2022)/Paper.Lantern.Festival.Documentary.2011.1080p.WEB.x264.mkv', title: 'Paper Lanterns', year: 2022, episode: null, score: 0.31, libraryId: 9 },
        { id: 2, kind: 'tv', path: '/Volumes/Library Disk/CineHarbor/TV Shows/Harbor Lights (2019)/Season 01/Harbour.Lights.UK.S01E01.720p.mkv', title: 'Harbor Lights', year: 2019, episode: 'S01E01', score: 0.42, libraryId: 44 },
      ],
    },
    // The list is folded under its count until tapped.
    steps: [{ click: 'suspicious.title' }],
  },
  {
    name: 'organize/suspicious-playing',
    description: 'A wrong match removed from the suspicious list while it plays: refused with the files, said with the TV, no code under Details',
    route: '/organize',
    overrides: {
      '/api/organize/suspicious': [
        { id: 1, kind: 'movie', path: '/Volumes/Library Disk/CineHarbor/Movies/Paper Lanterns (2022)/Paper.Lantern.Festival.Documentary.2011.1080p.WEB.x264.mkv', title: 'Paper Lanterns', year: 2022, episode: null, score: 0.31, libraryId: 9 },
      ],
      'POST /api/library/remove': reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }),
    },
    steps: [{ click: 'suspicious.title' }, { click: 'suspicious.remove' }, { click: 'suspicious.choice.titleUnsorted' }, { click: 'remove.do', in: 'li .pt-1' }, { waitFor: 'stopRemove.playingElsewhere' }],
  },
  {
    name: 'organize/suspicious-file-playing',
    description: 'A wrong match, this file only, sent back to the Organize folder while its title plays: refused, said with the TV, no code under Details',
    route: '/organize',
    overrides: {
      '/api/organize/suspicious': [
        { id: 1, kind: 'movie', path: '/Volumes/Library Disk/CineHarbor/Movies/Paper Lanterns (2022)/Paper.Lantern.Festival.Documentary.2011.1080p.WEB.x264.mkv', title: 'Paper Lanterns', year: 2022, episode: null, score: 0.31, libraryId: 9 },
      ],
      'POST /api/organize/suspicious/wrong': reply(409, { error: 'playing', tv: 'Study TV', player: 'p-lg1' }),
    },
    steps: [{ click: 'suspicious.title' }, { click: 'suspicious.remove' }, { click: 'remove.do', in: 'li .pt-1' }, { waitFor: 'stopRemove.playingElsewhere' }],
  },
  {
    name: 'organize/viewing-waiting',
    description: 'Apply tapped while someone watches: Organize waits, and starts by itself after the viewing',
    route: '/organize',
    overrides: ({ now }) => {
      let tapped = false;
      return {
        '/api/organize/status': status('ready'),
        '/api/organize/items': reply(200, items(), { 'x-organize-gen': '3' }),
        'POST /api/organize/apply': () => ((tapped = true), { ok: true, waiting: { id: '1731265331000' } }),
        '/api/viewing': () => watching(now, tapped ? { waiting: [{ id: '1731265331000', job: 'organize', at: new Date(now).toISOString() }] } : {}),
      };
    },
    steps: [{ click: 'organize.apply' }, { click: 'common.ok', in: '[role="alertdialog"]' }, { waitFor: 'organize.viewingWaiting' }],
  },
  {
    name: 'organize/viewing-waiting-list-cut',
    description: 'Apply tapped while someone watches, and the next look at the waiting list is cut: the tap\'s own line still shows',
    route: '/organize',
    overrides: ({ now }) => {
      let tapped = false;
      return {
        '/api/organize/status': status('ready'),
        '/api/organize/items': reply(200, items(), { 'x-organize-gen': '3' }),
        'POST /api/organize/apply': () => ((tapped = true), { ok: true, waiting: { id: '1731265331000' } }),
        // Away from home: every look after the tap is cut, so the page keeps the list it had before the tap.
        '/api/viewing': () => (tapped ? drop() : watching(now)),
      };
    },
    steps: [{ click: 'organize.apply' }, { click: 'common.ok', in: '[role="alertdialog"]' }, { waitFor: 'organize.viewingWaiting' }],
  },
];
