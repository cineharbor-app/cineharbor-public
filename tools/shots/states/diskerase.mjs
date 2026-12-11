// "Erase and make ready for the library" in its states: the row of the Library disks card, the sheet (what Core read,
// the question, a refusal), the erase's card while it runs and after it, and what else says a disk is being erased.
// Every answer is as Core sends it (fixtures/diskerase.mjs). The sheet's states are shot as the screen shows them
// (`fullPage: false`); the card's states also save the card alone (`focus`). The row's and the card's states are
// shot as the screen shows them too, scrolled to their card: Settings is a long page, and the close-up is what is
// looked at.
import { copy } from './home.mjs';
import { disks, updateStatus } from '../fixtures/base.mjs';
import { fakeCore, job, jobDone, oldRow, plexEnded, plexRefusal, plexRun, row, shown, shownAsked, NEW_ID } from '../fixtures/diskerase.mjs';

const at = (heading) => ({ route: '/settings', focus: heading, fullPage: false, steps: [{ scrollTo: heading }] });
const SETTINGS = at('disks.title');
// A state gives only the answers its screen asks for: the two reads for a row or a card, and the look for a sheet.
const READS = ['/api/library-disks', '/api/library-disks/erase'];
const only = (answers, keys) => Object.fromEntries(keys.map((k) => [k, answers[k]]));
const rows = (name, description, candidates, pending) => ({ name, description, ...SETTINGS, overrides: ({ now }) => only(fakeCore(now, { candidates, pending }).answers, READS) });
const sheet = (name, description, o, waitFor) => ({
  name, description, route: '/settings', fullPage: false,
  // While a disk is being erased the sheet asks nothing: no look.
  overrides: ({ now }) => only(fakeCore(now, typeof o === 'function' ? o(now) : o).answers, name === 'erase/sheet-running' ? READS : [...READS, 'POST /api/library-disks/erase/look']),
  steps: [{ click: 'disks.erase.button', section: 'disks.title' }, { waitFor }, { wait: 300 }],
});
// "Remove it from Plex" tapped on the refusal: what Core saved for the tap (`saved`), as the sheet then says it.
const plexSheet = (name, description, saved, waitFor) => ({
  name, description, route: '/settings', fullPage: false,
  overrides: ({ now }) => only(fakeCore(now, { look: plexRefusal(), plexTap: saved }).answers, [...READS, 'POST /api/library-disks/erase/look', 'POST /api/library-disks/erase/plex-remove']),
  steps: [{ click: 'disks.erase.button', section: 'disks.title' }, { click: 'disks.erase.plexRemove' }, { waitFor }, { wait: 300 }],
});
const card = (name, description, record, more = () => ({})) => ({ name, description, ...SETTINGS, overrides: ({ now }) => ({ ...only(fakeCore(now, { job: record(now), candidates: [] }).answers, READS), ...more(now) }) });
const refusedLook = (code, data, repeated = false) => ({ look: { state: 'refused', code, data, repeated } });
const stopped = { '/api/quiet-all': { phase: 'stopped', owing: [], working: false, ejected: [], notEjected: [], connected: ['/Volumes/Library Disk'] } };
const said = 'Error: -69888: Couldn\'t unmount disk';

export default [

  rows('erase/row', 'A disk that can be added as it is also offers "Erase and make ready for the library"', [row()]),
  rows('erase/row-read-only-windows', 'A Windows disk the Mac can only read: no Add, why, and the erase', [row({ name: 'Windows Disk', mount: '/Volumes/Windows Disk', fsType: 'ntfs', reason: 'read_only', readOnly: true })]),
  rows('erase/row-read-only-other', 'A disk the Mac opened for reading only (it may be damaged): no Add, why, and the erase', [row({ name: 'Camera Disk', mount: '/Volumes/Camera Disk', fsType: 'exfat', reason: 'read_only', readOnly: true })]),
  rows('erase/row-copy', 'The old disk of a library move: not added as it is, why, and the erase is offered for it', [oldRow(), row()]),
  rows('erase/row-add-unknown', 'A disk that can be added, whose CineHarbor folder Core could not read: Add, and under the row that it could not find out, with no erase', [row({ erase: { why: 'erase_unknown' } })]),
  rows('erase/row-part-of-set', 'A read-only disk the Mac shows as part of a set of disks: no Add, and why the app does not erase it', [row({ name: 'Set Disk', mount: '/Volumes/Set Disk', fsType: 'ntfs', reason: 'read_only', readOnly: true, erase: { why: 'erase_part_of_set' } })]),
  rows('erase/row-pending', 'A disk whose erase was begun and never seen to end: no Add, no erase, and what to do', [row({ erase: { why: 'erase_pending' } })], [{ name: 'Spare SSD', size: 4e12, newName: 'Library 2', at: 0 }]),
  sheet('erase/sheet-reading', 'The sheet while Core reads the disk: it says so, and how long the Mac can take', { look: { state: 'reading' } }, 'disks.erase.reading'),
  sheet('erase/sheet-ready-ssd', 'The question for an empty SSD the Mac itself calls an SSD: which disk, that it is for good, the format, the new name, the name to type; the red button is dead', {}, 'disks.erase.forGood'),
  sheet('erase/sheet-ready-kind', 'The question for a disk the Mac does not call an SSD: the owner is asked which kind it is', { candidates: [row({ name: 'Old Disk', mount: '/Volumes/Old Disk', fsType: 'exfat', sizeBytes: 24e12, freeBytes: 14.9e12 })], show: shownAsked() }, 'disks.erase.kindAsk'),
  sheet(
    'erase/sheet-copy',
    'The question for a disk that holds a copy of a library: the warning, the numbers, the date of the move, the kind, the tick',
    (now) => ({
      candidates: [oldRow()],
      show: shownAsked({ name: 'Library Disk old', mount: '/Volumes/Library Disk old', holdsCopy: true, copyBy: 'library', used: 10.8e12, libHolds: 9.1e12, moreHere: true, moveEnded: new Date(now - 6 * 86400e3).toISOString() }),
    }),
    'disks.erase.knowsCopy',
  ),
  sheet(
    'erase/sheet-copy-move',
    'The question for the old disk of a library move with nothing seen on it: it counts as a copy by the move alone, with its own warning, the date of the move and the tick',
    (now) => ({
      candidates: [oldRow({ holdsLibrary: false, reason: null, freeBytes: 23.9e12 })],
      show: shownAsked({ name: 'Library Disk old', mount: '/Volumes/Library Disk old', holdsCopy: true, copyBy: 'move', used: 3e8, almostEmpty: true, libHolds: 9.1e12, moveEnded: new Date(now - 6 * 86400e3).toISOString() }),
    }),
    'disks.erase.knowsCopy',
  ),
  sheet(
    'erase/sheet-copy-folder',
    'The question for a disk whose CineHarbor folder holds files outside the library\'s folders: it counts as a copy, with its own warning and the tick',
    { candidates: [row({ name: 'Old Disk', mount: '/Volumes/Old Disk', fsType: 'exfat', sizeBytes: 24e12, freeBytes: 22.1e12 })], show: shownAsked({ holdsCopy: true, copyBy: 'folder', used: 1.9e12, libHolds: 9.1e12 }) },
    'disks.erase.knowsCopy',
  ),
  sheet('erase/sheet-no-name', 'The question for a disk with no name: its size in the question, and the word to type', { show: shown({ name: null }) }, 'disks.erase.typeWord'),
  sheet('erase/sheet-same-as-other', 'Two plugged-in disks of one name and size: the sheet says where this one is and how much is on it', { show: shown({ sameAsOther: true, used: 310e9, almostEmpty: false }) }, 'disks.erase.forGood'),
  sheet('erase/sheet-refused-not-calm', 'A look refused for the mode: what is true now, and to ask again when it is over; no button to erase', refusedLook('erase_not_calm', { now: 'stopWaiting' }), 'disks.erase.close'),
  sheet('erase/sheet-refused-library-stopped', 'A look refused under Stop everything with the library\'s disks ejected', refusedLook('erase_library_not_seen_stopped'), 'disks.erase.close'),
  sheet('erase/sheet-refused-rootfolder', 'A look refused for a folder the engines still list on the disk: the folder, set apart', refusedLook('erase_used_by_rootfolder', { folder: '/Volumes/Spare SSD/CineHarbor/Movies' }), 'disks.erase.close'),
  sheet('erase/sheet-refused-plex', 'A look refused for a Plex folder on a disk that is not a library disk: the folder, set apart, and "Remove it from Plex"', refusedLook('erase_used_by_plex', { folder: '/Volumes/Spare SSD/CineHarbor/Movies', offer: 1 }), 'disks.erase.plexRemove'),
  plexSheet('erase/sheet-plex-working', '"Remove it from Plex" tapped: home works on it behind a saved phase; the sheet says so, that it can take minutes, and that it can be closed', (now) => plexRun(now), 'disks.erase.plexRemoving'),
  plexSheet('erase/sheet-plex-no-answer', 'Plex did not answer: the folder may still be listed (never "nothing was changed"), and "Try again"', (now) => plexEnded(now, 'no_answer'), 'disks.erase.plexAgain'),
  plexSheet('erase/sheet-plex-only-give', 'The folder is the only folder of its Plex library: said with the library\'s name, and the library disk\'s folder can be given to it first', (now) => plexEnded(now, 'left', { why: 'only_folder', library: 'Old films', canGive: '/Volumes/Library Disk/CineHarbor/Movies' }), 'disks.erase.plexGive'),
  plexSheet('erase/sheet-plex-only-else', 'The only folder of its Plex library and no folder to give: what to do in Plex, and "Check again"', (now) => plexEnded(now, 'left', { why: 'only_folder', library: 'Old films', canGive: null }), 'disks.erase.plexCheck'),
  sheet('erase/sheet-refused-backup', 'A look refused for a backup disk of the Mac', refusedLook('erase_backup_disk'), 'disks.erase.close'),
  sheet('erase/sheet-refused-repeated', 'The third "ask again in a few minutes" in a row: also that waiting will not mend it', refusedLook('erase_mac_silent', undefined, true), 'disks.erase.wontMend'),
  sheet('erase/sheet-running', 'The row\'s button tapped while a disk is being erased: the sheet shows that erase and asks nothing', (now) => ({ job: job('erasing', now) }), 'disks.erase.close'),
  card('erase/checking', 'The card while Core checks the disk once more before the erase', (now) => job('checking', now)),
  card('erase/erasing', 'The card while the Mac erases the disk', (now) => job('erasing', now)),
  card('erase/looking', 'The card while Core looks for the disk under its new name (the Mac\'s end was seen)', (now) => job('looking', now)),
  card('erase/looking-unseen', 'The card while Core looks and the Mac\'s end was not seen; "Start everything again" runs meanwhile', (now) => job('looking', now, { sentence: 'lookingUnseen', toolSeen: false, mode: 'stopped', startMeanwhile: true })),
  card('erase/done', 'The erase ended well: the new name and format, and the one button that adds the disk', (now) => jobDone(now)),
  card('erase/done-hdd', 'The erase of a hard disk ended well: the format\'s name as Disk Utility shows it', (now) => jobDone(now, { format: 'Journaled HFS+', disk: { name: 'Old Disk', size: 24e12 } })),
  card('erase/done-stopped', 'The erase ended well while everything is stopped: no Add button, add it after everything is started again', (now) => jobDone(now, { mode: 'stopped', sentence: 'doneStopped', add: null, addWhy: 'stop_everything_on' }), () => stopped),
  card('erase/done-other-mount', 'The erase ended well, but the Mac opened the disk at another place: where, and what to do; no Add button', (now) =>
    jobDone(now, { sentence: 'doneOtherMount', add: null, addWhy: 'other_mount', result: { uuid: NEW_ID, mount: '/Volumes/Library 2 1', name: 'Library 2', fsType: 'apfs', partKept: 'yes' } }),
  ),
  card('erase/failed', 'The Mac did not erase the disk, in words of no known kind: see Details', (now) => job('failed', now, { sentence: 'failed', said: 'Error: -69877: Couldn\'t open device' })),
  card('erase/failed-in-use', 'The Mac did not erase the disk: something uses it', (now) => job('failed', now, { sentence: 'failedInUse', said })),
  card('erase/failed-not-allowed', 'The Mac did not erase the disk: it did not let CineHarbor do it', (now) => job('failed', now, { sentence: 'failedNotAllowed', said: 'Error: -69879: Operation not permitted' })),
  card('erase/failed-gone', 'The Mac did not erase the disk: it could not find it', (now) => job('failed', now, { sentence: 'failedGone', said: 'Could not find disk for CCCCCCCC' })),
  card('erase/unknown', 'It is not known whether the disk was erased: what not to do, and that the Mac must be restarted', (now) => job('unknown', now, { sentence: 'unknown' })),
  card('erase/unknown-unchanged', 'The disk looks unchanged, but the Mac never said it gave up', (now) => job('unknown', now, { sentence: 'unknownUnchanged' })),
  card('erase/unknown-others', 'After the erase another disk is missing from the Mac\'s list', (now) => job('unknown', now, { sentence: 'unknownOthers', missing: ['Photos Disk', 'Library Disk'] })),
  card('erase/refused-check', 'The check right before the erase refused: the disk changed since the question', (now) => job('refused', now, { code: 'erase_disk_changed' })),
  card('erase/refused-not-calm', 'The check refused because everything was being started again meanwhile', (now) => job('refused', now, { mode: 'stopped', code: 'erase_not_calm', data: { now: 'starting' } })),
  {
    name: 'erase/move-old-erased',
    description: 'The library move\'s card after its old disk was erased from the Library disks card: it no longer says the old disk holds a copy',
    ...at('move.title'),
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { phase: 'done', copiedBytes: 9.1e12, rateBps: 0, sourceName: 'Library Disk', oldDisk: 'erased' }) }),
  },
  {
    name: 'erase/move-old-maybe-erased',
    description: 'The library move\'s card when an erase of its old disk was begun and its end is not known',
    ...at('move.title'),
    overrides: ({ now }) => ({ '/api/library-move': copy(now, { phase: 'done', copiedBytes: 9.1e12, rateBps: 0, sourceName: 'Library Disk', oldDisk: 'maybe' }) }),
  },
  {
    name: 'erase/update-waits',
    description: 'A new version is in place and its restart waits for the erase of a disk: the Updates card says so, and until when at the most',
    ...at('updates.title'),
    overrides: ({ now }) => ({
      ...only(fakeCore(now, { job: job('erasing', now), candidates: [] }).answers, READS),
      '/api/update/status': updateStatus(now, { latest: '0.9.231', available: true, state: 'restarting', waitingFor: 'disk_erase_running', changes: { he: ['דיסק חיצוני אפשר למחוק ולהכין לספרייה מההגדרות'], en: ['An external disk can be erased and made ready for the library from Settings'] } }),
    }),
  },
  {
    name: 'erase/update-not-installed',
    description: 'An install tapped while a disk is being erased: not installed yet, and why',
    ...at('updates.title'),
    overrides: ({ now }) => ({
      ...only(fakeCore(now, { job: job('erasing', now), candidates: [] }).answers, READS),
      '/api/update/status': updateStatus(now, { latest: '0.9.231', available: true, error: 'disk_erase_running' }),
    }),
  },
];
