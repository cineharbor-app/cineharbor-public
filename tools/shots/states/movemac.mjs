// "Move to a new Mac" (core/src/system/movemac.ts, movechecks.ts, handedover.ts; web/src/components/MoveMac.tsx): the
// Settings card in each phase of the preparation, the checks after the move on Home and in Settings, and the page a
// handed-over Mac shows. The answers are the shapes Core sends: GET /api/move-mac (server.ts: `prepare` is the stored
// record with `working`, `after` is movechecks.ts `afterView`) and, on a handed-over Mac, GET /api/settings with
// `handedOver` (handedover.ts `handedOverView`). Made-up names only.
import { settings } from '../fixtures/base.mjs';
import { siteMove } from '../fixtures/sites.mjs';

const MIN = 60_000;
const status = (prepare, o = {}) => ({ prepare: { working: null, ...prepare }, blocked: null, after: null, handedOver: null, ...o });
const check = (id, status, code, o = {}) => ({ id, status, code, at: Date.now(), ...o });

/** The checks 12 minutes after the arrival: disks and torrents passed (the pause resumed), Plex starting, a TV off, the address changed. */
const after = (o = {}) => ({
  phase: 'checking',
  arrivedAt: Date.now() - 12 * MIN,
  preparedAt: Date.now() - 3 * 3600e3,
  fromVersion: '0.9.317',
  lastRound: Date.now() - 20_000,
  pauseResumed: Date.now() - 6 * MIN,
  doneAt: null,
  canHide: true,
  checks: [
    check('disks', 'passed', 'all_here', { n: { count: 2 } }),
    check('engines', 'passed', 'ready'),
    check('torrents', 'passed', 'all_here', { n: { have: 412, had: 412, ...siteMove.counts(0, 57) } }),
    check('titles', 'passed', 'same', { n: { shows: 83, showsHad: 83, movies: 257, moviesHad: 257 } }),
    check('plex', 'not_yet', 'starting'),
    check('tvs', 'not_yet', 'not_checked', { names: ['Bedroom TV'] }),
    check('remote', 'passed', 'running'),
    check('updates', 'passed', 'same', { n: { channel: 'beta' } }),
    check('address', 'not_yet', 'changed_app'),
    check('firewall', 'passed', 'allows'),
  ],
  ...o,
});

/**
 * The same, a few minutes in: a disk back as "<name> 1", a private site's torrents missing (with no site: fewer torrents),
 * the downloads still paused.
 */
const troubled = () =>
  after({
    arrivedAt: Date.now() - 4 * MIN,
    pauseResumed: null,
    canHide: false,
    checks: [
      check('disks', 'failed', 'other_name', { names: ['Fast SSD → Fast SSD 1'] }),
      check('engines', 'passed', 'ready'),
      check('torrents', 'failed', siteMove.missingCode ?? 'fewer', { n: { have: 410, had: 412, ...siteMove.counts(2, 57) } }),
      check('titles', 'passed', 'same', { n: { shows: 83, showsHad: 83, movies: 257, moviesHad: 257 } }),
      check('plex', 'passed', 'same', { n: { libraries: 2 } }),
      check('tvs', 'passed', 'all_answer', { n: { count: 2 } }),
      check('remote', 'not_yet', 'starting'),
      check('updates', 'not_yet', 'not_answering'),
      check('address', 'passed', 'same'),
      check('firewall', 'failed', 'blocks'),
    ],
  });

export default [
  {
    name: 'settings/move-mac-idle',
    description: 'The "Move to a new Mac" card before anything: what preparing does, how long, the private site seeding note (only with a private site installed), the button and the guide',
    route: '/settings',
    focus: 'newMac.title',
  },
  {
    name: 'settings/move-mac-guide',
    description: 'The guide opened from the card: the Hebrew guide drawn inside the app (headings, lists, the table), with Close',
    route: '/settings',
    fullPage: false,
    steps: [{ click: 'newMac.guide' }, { wait: 800 }],
  },
  {
    name: 'settings/move-mac-blocked',
    description: 'The card while a library move runs: Prepare is off, and the line says why and when to try again',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'idle' }, { blocked: 'library_move_running' }) },
  },
  {
    name: 'settings/move-mac-preparing',
    description: 'Preparing, in its backup step: the steps with the current one marked, and Cancel',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'backup', at: Date.now() - 4 * MIN, phaseAt: Date.now() - 2 * MIN, pausedAt: 'x', working: 'backup' }) },
  },
  {
    name: 'settings/move-mac-retrying',
    description: 'Preparing, a step that did not work yet and is tried every minute: the engine\'s words kept left to right',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'pausing', phaseAt: Date.now() - 6 * MIN, error: 'engines_not_ready: the engines do not answer', errorSince: Date.now() - 5 * MIN }) },
  },
  {
    name: 'settings/move-mac-failed',
    description: 'The preparation stopped: the backup missed a part three times; what to do, Try again and Cancel',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'failed', failed: { code: 'backup_incomplete', from: 'backup', at: Date.now(), detail: 'sonarr: no backup file appeared' } }) },
  },
  {
    name: 'settings/move-mac-undoing',
    description: 'Cancelled: everything is starting again on this Mac',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'undoing', phaseAt: Date.now() }) },
  },
  {
    name: 'settings/move-mac-ready',
    description: 'Ready (the seconds before Core restarts into the handed-over page): every step done, and the Migration Assistant steps',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'ready', handedOver: { uuid: 'x', at: Date.now() } }) },
  },
  {
    name: 'handed/over',
    description: 'A Mac that handed over to the new one: the only page Core serves there, with the steps and Undo the move',
    route: '/',
    overrides: ({ lang }) => ({
      '/api/settings': { ...settings(lang), handedOver: { at: Date.now() - 20 * MIN, idKnown: true, backupDir: '/Users/home/Library/Application Support/CineHarbor/backups/2026-11-27-10-00' } },
    }),
  },
  {
    name: 'home/after-move',
    description: 'Home on the new Mac 12 minutes after the move: only the checks that have not passed, and the link to the details',
    route: '/',
    overrides: { '/api/move-mac': status({ phase: 'idle' }, { after: after() }) },
  },
  {
    name: 'settings/after-move',
    description: 'The checks after the move in Settings: every check, the pause resumed, Check again and Hide',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'idle' }, { after: after() }) },
  },
  {
    name: 'settings/after-move-trouble',
    description: 'The checks after the move with findings: a disk back as "<name> 1", a private site\'s torrents missing (counts only, never names), the firewall blocking; the downloads stay paused',
    route: '/settings',
    focus: 'newMac.title',
    overrides: { '/api/move-mac': status({ phase: 'idle' }, { after: troubled() }) },
  },
];
