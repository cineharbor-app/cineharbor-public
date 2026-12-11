import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdictOf, type PackFacts, type QueueFacts } from '../src/engines/verdict.ts';

// What Home says about a download (`verdict`): a need only the owner can end, a calm note, nothing, or null
// (not known right now). One test per row of the table (docs/STATE-MACHINES.md, 12.5), and its two rules: a
// row that cannot apply to the download's status is passed over, and a case the table answers with "nothing"
// never falls through to a later need.

const NOW = 2_000_000_000; // seconds
const HOUR = 3600;
const H = 'a'.repeat(40);

type Rec = QueueFacts['records'][number];
const msgs = (...m: string[]) => [{ title: 'x', messages: m }];
const rec = (o: Partial<Rec> = {}): Rec => ({ id: 1, downloadId: H, title: 'Show.S01E01.1080p', trackedDownloadState: 'importBlocked', indexer: '', episodeId: 11, seriesId: 5, ...o });
const row = (o: Record<string, unknown> = {}) => ({ hash: H, name: 'Show.S01E01.1080p', state: 'stalledUP', progress: 1, num_complete: 5, size: 1e9, total_size: 1e9, ratio: 0, seeding_time: 0, tracker: 'udp://open/announce', category: 'tv', ...o });

const q = (o: Partial<QueueFacts> = {}): QueueFacts => ({
  source: 'tv',
  records: [rec()],
  allListedInLibrary: false,
  junk: [],
  blockedButImported: false,
  listRead: true,
  torrent: row(),
  trackers: false,
  releasing: false,
  cleaner: { paused: false, diskAway: false },
  memory: null,
  ...o,
});
const job = (o: Record<string, unknown> = {}) => ({ seriesId: 1, show: 'Show', title: 'Show.S01-S04', mode: { kind: 'all' as const }, at: 1, hash: H, selected: true, ...o });
const p = (o: Partial<PackFacts> = {}): PackFacts => ({ source: 'pack', job: job(), listRead: true, torrent: row({ category: 'cineharbor-packs', state: 'downloading', progress: 0.5 }), trackers: false, memory: null, ...o });
const deadRow = (o: Record<string, unknown> = {}) => row({ category: 'cineharbor-packs', state: 'stalledDL', progress: 0.5, num_complete: 0, time_active: 13 * HOUR, last_activity: NOW - 25 * HOUR, added_on: NOW - 30 * HOUR, ...o });

test('P5 a pack waiting for the show to accept DVD quality is a calm note; importing, or anything else, says nothing', () => {
  assert.deepEqual(verdictOf(p({ job: job({ dvdWaitAt: 5 }), torrent: row({ category: 'cineharbor-packs' }) }), NOW), { note: 'packWaits' });
  assert.deepEqual(verdictOf(p({ job: job({ dvdWaitAt: 5 }), listRead: false, torrent: undefined }), NOW), { note: 'packWaits' }, 'a row that cannot apply (dead) is passed over');
  assert.equal(verdictOf(p({ job: job({ commandId: 4 }), listRead: false, torrent: undefined }), NOW), undefined);
  assert.equal(verdictOf(p({ job: job({ dvdWaitAt: 5, sdReady: true, commandId: 4 }) }), NOW), undefined, 'the wait is over once the show takes DVD quality');
});

// ---------- a queue download blocked or pending import ----------

test('Q1 what the cleaner removes as a fake or an upscale is a calm note, "once downloads resume" while it cannot run', () => {
  const fake = { records: [rec({ statusMessages: msgs("Caution: Found executable file with extension: '.exe'") })], junk: ['fake' as const] };
  assert.deepEqual(verdictOf(q(fake), NOW), { note: 'fakeRemoves' });
  assert.deepEqual(verdictOf(q({ ...fake, junk: ['upscale'] }), NOW), { note: 'cleanerRemoves' });
  assert.deepEqual(verdictOf(q({ ...fake, cleaner: { paused: true, diskAway: false } }), NOW), { note: 'fakeRemoves', waits: 'resume' });
  assert.deepEqual(verdictOf(q({ ...fake, cleaner: { paused: false, diskAway: true } }), NOW), { note: 'fakeRemoves', waits: 'disk' });
  assert.deepEqual(verdictOf(q({ ...fake, cleaner: { paused: true, diskAway: true } }), NOW), { note: 'fakeRemoves', waits: 'resume' }, 'paused wins: the disk alone is not enough');
  // Its torrent gone and its site not known: the cleaner asks a tracker list qBittorrent cannot give, and skips it for good.
  assert.deepEqual(verdictOf(q({ ...fake, torrent: undefined, trackers: null }), NOW), { need: 'engineSays', says: "Caution: Found executable file with extension: '.exe'" });
  assert.deepEqual(verdictOf(q({ ...fake, torrent: undefined, trackers: false }), NOW), { note: 'fakeRemoves' }, 'remembered: the cleaner acts');
  assert.equal(verdictOf(q({ ...fake, listRead: false, torrent: undefined, trackers: null }), NOW), null);
});

const notUp = (o: Partial<Rec> = {}) => rec({ statusMessages: msgs('Not a Custom Format upgrade for existing episode file(s).'), ...o });

test('two rows on one record: the earlier row decides (unclear before lost files, "does not exist" before "not a video file"); a fake on a record that is only failed is the cleaner\'s', () => {
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('Unable to parse file', 'Import failed, path does not exist or is not accessible by Sonarr: /data/x') })] }), NOW), { need: 'unclear' });
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('Import failed, path does not exist: /data/x', 'Sample.mkv is not a video file') })], torrent: undefined }), NOW), { need: 'filesGone' });
  const fake = msgs("Caution: Found executable file with extension: '.exe'");
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'failedPending', statusMessages: fake })], junk: ['fake'] }), NOW), { note: 'fakeRemoves' });
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'failed', statusMessages: fake })], junk: ['fake'] }), NOW), { note: 'fakeRemoves' });
});

test('Q4 a show whose episode cannot be told needs the owner; a movie the cleaner will import is a note, any other the owner\'s (core/test/movieimport.test.ts), and never falls through to a later need', () => {
  const unclear = { records: [rec({ statusMessages: msgs('Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible.') })] };
  assert.deepEqual(verdictOf(q(unclear), NOW), { need: 'unclear' });
  assert.deepEqual(verdictOf(q({ ...unclear, listRead: false, torrent: undefined, trackers: null }), NOW), { need: 'unclear' }, 'no row before it can apply: the list is not needed');
  assert.deepEqual(verdictOf(q({ source: 'movies', records: [rec({ movieId: 3, episodeId: undefined, statusMessages: msgs('Manual Import required') })] }), NOW), { note: 'movieImport' });
  assert.deepEqual(verdictOf(q({ source: 'movies', records: [rec({ movieId: 3, episodeId: undefined, statusMessages: msgs('Unknown Movie', 'path does not exist') })], torrent: undefined }), NOW), { need: 'unclearMovie' });
});

test('Q5a files not found that the cleaner can recheck (its own test, the torrent listed) say nothing; the list not read is null', () => {
  const lost = { records: [rec({ statusMessages: msgs('Import failed, path does not exist or is not accessible by Sonarr: /data/x') })] };
  assert.equal(verdictOf(q(lost), NOW), undefined);
  assert.equal(verdictOf(q({ ...lost, listRead: false, torrent: undefined }), NOW), null);
});

test('Q5b files not found that nobody rechecks need the owner', () => {
  const lost = rec({ statusMessages: msgs('Import failed, path does not exist or is not accessible by Sonarr: /data/x') });
  assert.deepEqual(verdictOf(q({ records: [lost], torrent: undefined }), NOW), { need: 'filesGone' });
  assert.deepEqual(verdictOf(q({ records: [{ ...lost, downloadId: undefined }], torrent: undefined }), NOW), { need: 'filesGone' });
});

test('Q5c no video in it needs the owner', () => {
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('No files found are eligible for import in /data/x') })], torrent: undefined }), NOW), { need: 'noVideo' });
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('Sample.mkv is not a video file') })] }), NOW), { need: 'noVideo' });
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('No video files were found in the selected folder') })] }), NOW), { need: 'noVideo' });
  // "No files found are eligible" with its torrent listed is the cleaner's to recheck.
  assert.equal(verdictOf(q({ records: [rec({ statusMessages: msgs('No files found are eligible for import in /data/x') })] }), NOW), undefined);
});

test('Q6 a failed download says nothing (the engine removes it and looks again), even with files not found', () => {
  assert.equal(verdictOf(q({ records: [rec({ trackedDownloadState: 'failed', statusMessages: msgs('Download failed') })] }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [rec({ trackedDownloadState: 'failedPending', statusMessages: msgs('path does not exist') })], torrent: undefined }), NOW), undefined);
});

// The Core check's own test (step 1a): the engine retries an import it put off for a reason that passes.
test('a show waiting to import because its episode title is still TBA is not a need (the engine imports it by itself)', () => {
  const v = verdictOf({ source: 'tv', records: [{ id: 1, downloadId: H, title: 'Show.S02E05.1080p', trackedDownloadState: 'importPending', indexer: 'Site', episodeId: 5, seriesId: 2, statusMessages: [{ title: 'Show.S02E05.1080p.mkv', messages: ['Episode has a TBA title and recently aired'] }] }], allListedInLibrary: false, junk: [], blockedButImported: false, listRead: true, torrent: { hash: H, state: 'stalledUP', progress: 1, tracker: 'udp://x/a', category: 'tv' }, trackers: false, releasing: false, cleaner: { paused: false, diskAway: false }, memory: null } as never, 2e9);
  assert.ok(!(v && 'need' in v), `got ${JSON.stringify(v)}`);
});

test('Q7 a message no row knows on a pending import (the engine still tries it) is a calm note; the same on a blocked one needs the owner', () => {
  const tba = msgs('Episode has a TBA title and recently aired');
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'importPending', statusMessages: tba })] }), NOW), { note: 'enginePending' });
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'importPending', errorMessage: 'File is locked' })] }), NOW), { note: 'enginePending' });
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'importBlocked', statusMessages: tba })] }), NOW), { need: 'engineSays', says: 'Episode has a TBA title and recently aired' });
  // A pack with one episode blocked by such a message and another pending: the blocked one decides.
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'importPending', statusMessages: tba }), rec({ id: 2, episodeId: 12, statusMessages: msgs('Something new') })] }), NOW), { need: 'engineSays', says: 'Something new' });
  // Its blocked record says nothing, its pending one does: the engine is still at it.
  assert.deepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'importPending', statusMessages: tba }), rec({ id: 2, episodeId: 12 })] }), NOW), { note: 'enginePending' });
});

test('Q7 blocked or pending with a message no row knows needs the owner; pending with no message says nothing', () => {
  assert.deepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('Something new the engine says') })] }), NOW), { need: 'engineSays', says: 'Something new the engine says' });
  assert.deepEqual(verdictOf(q({ records: [rec({ errorMessage: 'Something else' })] }), NOW), { need: 'engineSays', says: 'Something else' });
  assert.equal(verdictOf(q({ records: [rec({ trackedDownloadState: 'importPending' })] }), NOW), undefined);
});

// ---------- a queue download downloading or queued ----------

const dl = (o: Partial<Rec> = {}) => rec({ trackedDownloadState: 'downloading', ...o });
const stalled = (o: Record<string, unknown> = {}) => row({ state: 'stalledDL', num_complete: 0, progress: 0.4, ...o });

test('a downloading or queued download says nothing else: seeders somewhere, receiving data, queued, an error state, the engine\'s own warning; not listed says nothing; the list not read is null', () => {
  const warn = dl({ statusMessages: msgs('The download is stalled with no connections') });
  assert.equal(verdictOf(q({ records: [warn], torrent: stalled({ num_complete: 2 }) }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [warn], torrent: row({ state: 'downloading', num_complete: 0, progress: 0.4 }) }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [dl()], torrent: row({ state: 'queuedDL', num_complete: 0, progress: 0 }) }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [dl()], torrent: row({ state: 'error', progress: 0.4 }) }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [dl()], torrent: undefined }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [dl()], listRead: false, torrent: undefined }), NOW), null);
});

// ---------- the rules ----------

test('a season pack a one-episode job is letting go, and a download whose listed records are all in the library, get no verdict', () => {
  assert.equal(verdictOf(q({ records: [rec({ statusMessages: msgs('Something new') })], releasing: true }), NOW), undefined);
  assert.equal(verdictOf(q({ records: [rec({ statusMessages: msgs('Episode file already imported') })], allListedInLibrary: true }), NOW), undefined);
});

test('a row whose fact is not known gives null only when it is the first row that can apply', () => {
  // An episode that cannot be told, with qBittorrent silent: Q1 to Q3 cannot apply (no junk, nothing in the
  // library, an upgrade), so the need is known.
  const unclear = rec({ statusMessages: msgs('Unable to parse file') });
  assert.deepEqual(verdictOf(q({ records: [unclear], listRead: false, torrent: undefined, trackers: null }), NOW), { need: 'unclear' });
  // A fake with qBittorrent silent: Q1 can apply and needs the list.
  assert.equal(verdictOf(q({ records: [rec({ statusMessages: msgs("Found executable file with extension: '.exe'") })], junk: ['fake'], listRead: false, torrent: undefined, trackers: null }), NOW), null);
});

test('nothing falls through: what the table answers with "nothing" never reaches the last need', () => {
  const engineSays = { need: 'engineSays' };
  assert.notDeepEqual(verdictOf(q({ source: 'movies', records: [rec({ movieId: 3, statusMessages: msgs('Unknown Movie') })] }), NOW), engineSays);
  assert.notDeepEqual(verdictOf(q({ records: [rec({ statusMessages: msgs('path does not exist') })] }), NOW), engineSays);
  assert.notDeepEqual(verdictOf(q({ records: [rec({ trackedDownloadState: 'failed', statusMessages: msgs('whatever') })] }), NOW), engineSays);
  assert.notDeepEqual(verdictOf(q({ records: [dl({ statusMessages: msgs('qBittorrent is reporting an error') })], torrent: row({ state: 'error' }) }), NOW), engineSays);
});

