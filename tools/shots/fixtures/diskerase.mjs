// The disk erase's answers, as Core really sends them (core/src/system/diskerase.ts `shown`, `view`, `lookView`,
// `status`; core/src/system/librarydisks.ts list(); core/test/diskeraseroutes.test.ts), for the picture states
// (states/diskerase.mjs) and the driving tests (drive/diskerase.test.mjs). Made-up disks and ids only.
import { disks } from './base.mjs';
import { reply } from '../mocks.mjs';

export const SSD_ID = 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC';
export const OLD_ID = 'BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB';
export const NEW_ID = 'DDDDDDDD-4444-4444-8444-DDDDDDDDDDDD';
export const TOKEN = '0123456789abcdef0123456789abcdef';
export const LOOK = 'look-1';

/** A row of a disk that is not in the library (a candidate of `LibraryDisks.list()`), with the erase offered. */
export const row = (o = {}) => ({ name: 'Spare SSD', mount: '/Volumes/Spare SSD', fsType: 'apfs', freeBytes: 3.99e12, sizeBytes: 4e12, holdsLibrary: false, sameNameAs: null, reason: null, renameTo: null, readOnly: false, erase: { key: SSD_ID }, ...o });
/** The old disk of a library move: it holds a library's folders, so it is not added as it is; the erase is offered for
 *  it, by its own id (Core's gate for a copy of a library is open). */
export const oldRow = (o = {}) => row({ name: 'Library Disk old', mount: '/Volumes/Library Disk old', fsType: 'exfat', freeBytes: 13.2e12, sizeBytes: 24e12, holdsLibrary: true, reason: 'disk_has_library', erase: { key: OLD_ID }, ...o });

/** What the owner is shown for the empty SSD the Mac itself calls solid state. */
export const shown = (o = {}) => ({
  name: 'Spare SSD', mount: '/Volumes/Spare SSD', size: 4e12, fsType: 'apfs', readOnly: false, kind: 'ssd', kindLikely: 'ssd',
  formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: null }, used: 2e8, almostEmpty: true, holdsCopy: false, copyBy: null, libHolds: null, moreHere: false,
  moveEnded: null, sameAsOther: false, proposedName: 'Library 2', ...o,
});
/** A disk the Mac does not call solid state (a hard disk says nothing): the owner is asked which kind it is. */
export const shownAsked = (o = {}) =>
  shown({ name: 'Old Disk', mount: '/Volumes/Old Disk', size: 24e12, fsType: 'exfat', kind: null, kindLikely: 'hdd', formats: { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { format: 'Journaled HFS+', reason: 'hdd' } }, used: 9.1e12, almostEmpty: false, ...o });

/** The erase's record as the card gets it; `now` for its times. */
export const job = (phase, now, o = {}) => ({
  id: 'a1b2c3d4e5f6', phase, mode: 'ready', disk: { name: 'Spare SSD', size: 4e12 }, newName: 'Library 2', format: 'APFS',
  startedAt: now - 60e3, actAt: phase === 'checking' ? null : now - 40e3, lookAt: ['checking', 'erasing'].includes(phase) ? null : now - 20e3, endedAt: ['checking', 'erasing', 'looking'].includes(phase) ? null : now - 5e3,
  until: phase === 'checking' ? now + 3 * 60e3 : phase === 'erasing' ? now + 9 * 60e3 : phase === 'looking' ? now + 29 * 60e3 : null,
  toolSeen: phase === 'looking', sentence: phase === 'refused' ? null : phase, code: null, data: null, repeated: false, said: null, result: null, missing: [], startMeanwhile: false, add: null, addWhy: null, ...o,
});
/** An erase that ended well, with the one button's mount and id. */
export const jobDone = (now, o = {}) =>
  job('done', now, { result: { uuid: NEW_ID, mount: '/Volumes/Library 2', name: 'Library 2', fsType: 'apfs', partKept: 'yes' }, add: { mount: '/Volumes/Library 2', uuid: NEW_ID }, ...o });

/** Core's saved "Remove it from Plex" as the sheet reads it (core/src/system/diskerase.ts `PlexRemoveRecord`, `plexRemoveView`). */
export const plexRun = (now, o = {}) => ({ id: 'p1a2b3c4d5e6', key: SSD_ID, folder: '/Volumes/Spare SSD/CineHarbor/Movies', give: false, phase: 'working', startedAt: now - 2000, until: now + 4 * 60e3, ...o });
/** That run, ended (`end`: done, left, no_answer, not_connected, busy; `why`, `library`, `canGive` for `left`). */
export const plexEnded = (now, end, o = {}) => plexRun(now, { phase: 'ended', endedAt: now - 500, until: null, end, ...o });
/** The look's refusal for a Plex folder on the disk, with "Remove it from Plex" offered. */
export const plexRefusal = (folder = '/Volumes/Spare SSD/CineHarbor/Movies') => ({ state: 'refused', code: 'erase_used_by_plex', data: { folder, offer: 1 }, repeated: false });

/**
 * A made-up Core for the erase's routes. `look`: what the look answers (default: ready, with `show`), or a function of
 * `st` for an answer that changes; `st.job` is the record, changed by the routes as Core changes it (a begun erase is
 * `checking`; a close and an Add remove an ended one). `st.plex`: the saved removal from Plex — the tap saves a run
 * that works (or what `plexTap` gives), and a test ends it by setting `st.plex` (the sheet reads it with the erase's status).
 */
export function fakeCore(now, o = {}) {
  const st = { job: o.job ?? null, added: false, plex: o.plex ?? null };
  const look = () => (typeof o.look === 'function' ? o.look(st) : (o.look ?? { state: 'ready', token: TOKEN, show: o.show ?? shown() }));
  const list = () => disks({ candidates: st.added ? [] : (o.candidates ?? [row()]) });
  return {
    st,
    answers: {
      '/api/library-disks': list,
      '/api/library-disks/erase': (req) => ({ job: st.job, pending: o.pending ?? [], plexRemove: st.plex, ...(req.query ? { look: req.query === `look=${LOOK}` ? { id: LOOK, ...look() } : null } : {}) }),
      'POST /api/library-disks/erase/look': () => ({ look: LOOK }),
      // `plexTap`: what the tap saves (default: a run that works); a picture state gives the end it shows.
      'POST /api/library-disks/erase/plex-remove': (req) => ((st.plex = o.plexTap ? o.plexTap(now, req.body ?? {}) : plexRun(now, { folder: req.body?.folder, give: req.body?.give === true })), { ok: true, plexRemove: st.plex }),
      'POST /api/library-disks/erase': (req, ctx) => (o.erase ? o.erase(req, ctx, st) : ((st.job = job('checking', now)), { ok: true, id: st.job.id })),
      'POST /api/library-disks/erase/close': (req) => {
        if (st.job?.id === req.body?.id && !['checking', 'erasing', 'looking'].includes(st.job.phase)) st.job = null;
        return { ok: true };
      },
      'POST /api/library-disks/add': (req, ctx) => (o.add ? o.add(req, ctx, st) : ((st.added = true), (st.job = null), { slug: 'library-2', name: 'Library 2' })),
    },
  };
}

/** A refusal as the erase's route sends it. */
export const refusal = (code, data) => reply(400, { error: code, ...(data ? { data } : {}) });
