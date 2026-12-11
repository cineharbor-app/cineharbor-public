// The disk erase in "State now" (its line, and what should never be true) and in the report (what only a real erase
// can show, with no id in full and no path in a home folder). Made-up records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateNow } from '../src/system/statenow.ts';
import { diskEraseLines } from '../src/system/diagnostics.ts';
import { eraseIt, setup, ERASE, ERASE_PENDING, LIBRARY_ID, NEW_ID, SSD_ID } from './erasemac.ts';

const NOW = 1_700_000_000_000;
const rec = (phase: string, more: object = {}) => ({ id: 'r', phase, mode: 'ready', target: { uuid: SSD_ID, name: 'Spare SSD', size: 1e12 }, newName: 'Library 2', format: 'APFS', startedAt: NOW - 60_000, actAt: NOW - 50_000, lookAt: NOW - 40_000, notes: [], times: {}, ...more });
const note = (more: object = {}) => ({ id: 'r', uuid: SSD_ID, partUuid: null, whole: 'disk6', wholeSize: 1, model: null, name: 'Spare SSD', size: 1e12, newName: 'Library 2', boot: 1_699_000_000, at: NOW - 3600_000, ...more });
function line(stored: Record<string, unknown>, o: { holds?: string[]; running?: boolean; boot?: number | null; libraryIds?: string[]; uptimeS?: number } = {}) {
  const lines = stateNow({ now: NOW, get: <T>(k: string) => (stored[k] ?? null) as T | null, holds: o.holds ?? [], engines: { phase: o.holds?.length ? 'idle' : 'ready' }, uptimeS: o.uptimeS ?? 3600, erase: { running: o.running ?? true, boot: o.boot ?? 1_699_000_000, libraryIds: o.libraryIds ?? [LIBRARY_ID] } });
  return lines.find((l) => l.machine === 'Disk erase')!;
}

test('State now has one line for the disk erase: idle, what it is doing to which disk, or how it ended', () => {
  assert.deepEqual(line({}), { machine: 'Disk erase', state: 'idle', since: undefined, detail: undefined, broken: [] });
  const states = [
    ['checking', {}, 'checking "Spare SSD"'],
    ['erasing', {}, 'erasing "Spare SSD" as "Library 2"'],
    ['looking', { toolEnd: { seen: true, code: 0 } }, "looking (the tool's end seen)"],
    ['looking', { toolEnd: { seen: false } }, "looking (the tool's end not seen)"],
    ['done', {}, 'done: "Library 2" ready'],
    ['failed', {}, 'not erased'],
    ['refused', { code: 'erase_disk_changed' }, 'refused: erase_disk_changed'],
  ] as const;
  for (const [phase, more, state] of states) {
    const l = line({ [ERASE]: rec(phase, more) });
    assert.equal(l.state, state);
    assert.deepEqual(l.broken, [], `${phase}: ${l.broken}`);
  }
  assert.equal(line({ [ERASE]: rec('checking', { target: { uuid: SSD_ID, name: null, size: 2e12 } }) }).state, 'checking the disk with no name (2000 GB)');
  assert.equal(line({ [ERASE]: rec('erasing') }).since, new Date(NOW - 50_000).toISOString());
  assert.equal(line({ [ERASE_PENDING]: [note()] }).detail, `erase pending for "Spare SSD" since ${new Date(NOW - 3600_000).toISOString()}`);
});

test('nothing is marked on a calm install, on a finished erase, or on an erase running while everything is stopped by "Stop everything" or being started again', () => {
  for (const phase of ['checking', 'erasing', 'looking']) {
    for (const quiet of ['stopped', 'starting']) {
      const l = line({ [ERASE]: rec(phase, { mode: 'stopped' }), 'quiet.all': { phase: quiet } }, { holds: ['stop_everything'] });
      assert.deepEqual(l.broken, [], `${phase} under ${quiet}`);
    }
  }
  assert.deepEqual(line({ [ERASE]: rec('done', { result: { uuid: NEW_ID } }) }).broken, []);
});

test('what should never be true of an erase is marked: a phase past its limit, an end that is not known, another disk missing, a job nothing is finishing, a mode that refuses it', () => {
  const marked = (stored: Record<string, unknown>, o?: Parameters<typeof line>[1]) => line(stored, o).broken!.join(' | ');
  assert.match(marked({ [ERASE]: rec('checking', { startedAt: NOW - 7 * 60_000 }) }), /checking for more than 6 minutes/);
  assert.match(marked({ [ERASE]: rec('erasing', { actAt: NOW - 13 * 60_000 }) }), /waiting for the Mac for more than 12 minutes/);
  assert.match(marked({ [ERASE]: rec('looking', { lookAt: NOW - 36 * 60_000 }) }), /looking for more than 35 minutes/);
  assert.equal(marked({ [ERASE]: rec('checking', { startedAt: NOW - 5 * 60_000 }) }), '');
  assert.match(marked({ [ERASE]: rec('unknown') }), /it is not known whether the disk was erased/);
  assert.match(marked({ [ERASE]: rec('unknown', { missing: ['Library Disk old'] }) }), /another disk may have been erased/);
  assert.match(marked({ [ERASE]: rec('looking') }, { running: false }), /nothing in this run of Core is finishing it/);
  // Right after a start of Core the pick-up has not run yet.
  assert.equal(marked({ [ERASE]: rec('looking') }, { running: false, uptimeS: 30 }), '');
  assert.match(marked({ [ERASE]: rec('erasing'), migrate: { phase: 'copying' } }), /while a library move runs/);
  assert.match(marked({ [ERASE]: rec('erasing'), 'disks.disconnected': { slug: 'main', name: 'Library Disk', at: 1 } }), /recorded as disconnected/);
  assert.match(marked({ [ERASE]: rec('erasing') }, { holds: ['library_switch'] }), /while the engines are held \(library_switch\)/);
  assert.match(marked({ [ERASE]: rec('erasing'), 'quiet.all': { phase: 'stopped' } }, { holds: ['stop_everything', 'disk_disconnected:main'] }), /while the engines are held/);
  for (const quiet of ['waiting', 'stopping']) assert.match(marked({ [ERASE]: rec('erasing'), 'quiet.all': { phase: quiet } }, { holds: quiet === 'stopping' ? ['stop_everything'] : [] }), /while everything is being stopped/);
});

test('a library disk that bears the mark of an erased disk, or of a disk with an erase pending, is marked; so is a note that outlived a restart of the Mac', () => {
  assert.match(line({ [ERASE]: rec('done', { result: { uuid: NEW_ID } }) }, { libraryIds: [LIBRARY_ID, NEW_ID.toLowerCase()] }).broken!.join(), /was not added from the erase's card/);
  assert.match(line({ [ERASE]: rec('failed') }, { libraryIds: [SSD_ID] }).broken!.join(), /is a library disk's id on file/);
  assert.match(line({ [ERASE_PENDING]: [note({ uuid: LIBRARY_ID })] }).broken!.join(), /a library disk bears the mark of a disk with an erase pending/);
  assert.match(line({ [ERASE_PENDING]: [note()] }, { boot: Math.round(NOW / 1000) }).broken!.join(), /although the Mac has restarted since/);
  assert.deepEqual(line({ [ERASE_PENDING]: [note()] }).broken, []);
  // The Mac's start time not read: nothing is claimed.
  assert.deepEqual(line({ [ERASE_PENDING]: [note()] }, { boot: null }).broken, []);
});

test('the report prints what only a real erase can show, from the stored record: the arguments with the id left out, the tool\'s end, the id after, the times', async () => {
  const env = setup();
  await eraseIt(env);
  const text = diskEraseLines((k) => env.state.get(k), 1_699_000_000, false).join('\n');
  assert.match(text, /the record: done: "Spare SSD" as "Library 2", APFS, with everything running/);
  assert.match(text, /the arguments as given: \w+ APFS "Library 2" <the target's id>/);
  assert.match(text, /the id given is the id the owner was asked about: yes \(the usual form\)/);
  assert.match(text, /the tool's end: seen, exit code 0, \d+ s after the act/);
  assert.match(text, /the volume's id after: another one \(the usual form\); the partition's id kept: yes/);
  assert.match(text, /mounted at \/Volumes\/<the asked name>: yes; the device number the same after: yes; the format after: apfs/);
  assert.match(text, /the census: 15 ids before the act; missing after: none/);
  assert.match(text, /the Mac's start time at the act: 1699000000; now: 1699000000; the same: yes/);
  const times = text.split('\n').find((l) => l.startsWith('how long (milliseconds): '))!;
  for (const read of ['sysctl', 'list', 'targetById', 'libraryByMount', 'libraryWhole', 'wholeDisk', 'formats', 'tmutil', 'apfsList', 'docker', 'check', 'tool', 'found']) assert.match(times, new RegExp(`\\b${read} \\d+`), read);
  assert.match(text, /note: handles: opened on 1 library folder\(s\), 0 could not be opened, 0 closed early/);
  assert.match(text, /the Mac's words \(not known\): Finished erase on disk/);
  assert.match(text, /erases pending .*: none/);
  // No volume id in full anywhere, of the target, the new volume or the library disk.
  for (const id of [SSD_ID, NEW_ID, LIBRARY_ID]) assert.ok(!text.toUpperCase().includes(id), id);
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text));
});

test('the report cuts the Mac\'s words to 400 letters, prints no id in full and no path in a home folder, and lists the ended erases and the notes', () => {
  const words = `Error: could not unmount ${['', 'Users', 'someone'].join('/')}/Desktop/thing and ${SSD_ID} serial ${'x'.repeat(2000)}`;
  const stored: Record<string, unknown> = {
    [ERASE]: rec('failed', { said: words, toolEnd: { seen: true, code: 1, at: NOW }, argv: ['verb', 'APFS', 'Library 2', SSD_ID], notes: ['Plex not asked: not connected'] }),
    'disks.eraseLog': [rec('refused', { code: 'erase_mac_silent', actAt: undefined }), rec('unknown', { toolEnd: { seen: false } })],
    [ERASE_PENDING]: [note()],
  };
  const lines = diskEraseLines(<T>(k: string) => (stored[k] ?? null) as T | null, null, false);
  const text = lines.join('\n');
  const said = lines.find((l) => l.startsWith("the Mac's words"))!;
  assert.ok(said.startsWith("the Mac's words (in use): Error: could not unmount (a path in a home folder: not printed) and <an id> serial xxx"));
  assert.equal(said.length, "the Mac's words (in use): ".length + 400);
  assert.ok(!text.includes('someone') && !text.includes(SSD_ID));
  assert.match(text, /the last 2 ended before it:\n {2}refused \(erase_mac_silent\): "Spare SSD".*the tool's end no tool.*\n {2}unknown: "Spare SSD".*the tool's end not seen/);
  assert.match(text, /erases pending .*:\n {2}"Spare SSD" as "Library 2", since .*the Mac's start time then 1699000000, now not read/);
  assert.match(text, /note: Plex not asked: not connected/);
  // With nothing stored the section says so.
  assert.match(diskEraseLines(() => null, null, false).join('\n'), /the record: none/);
});

// The erase sheet's "Remove it from Plex" works behind a saved phase now (it used to wait inside the request): its
// phase is on the erase's line, in fixed words, and a removal that works past its limit is marked.
test('State now says the erase sheet\'s Plex folder removal in fixed words, with no folder or disk name, and marks one that nothing finishes', () => {
  const plex = (more: object = {}) => ({ id: 'p', key: SSD_ID, folder: '/Volumes/Spare SSD/CineHarbor/TV', give: false, phase: 'working', startedAt: NOW - 60_000, ...more });
  const working = line({ 'disks.erase.plexRemove': plex() });
  assert.equal(working.detail, `a Plex folder is being taken out (the erase sheet) since ${new Date(NOW - 60_000).toISOString()}`);
  assert.deepEqual(working.broken, []);
  assert.match(line({ 'disks.erase.plexRemove': plex({ startedAt: NOW - 7 * 60_000 }) }).broken!.join(), /taking a Plex folder out \(the erase sheet\) has been working for more than 6 minutes/);
  const ended = line({ 'disks.erase.plexRemove': plex({ phase: 'ended', endedAt: NOW - 1000, end: 'left', why: 'only_folder', library: 'Old shows', canGive: null }), [ERASE_PENDING]: [note()] });
  assert.match(ended.detail!, /; the last Plex folder removal \(the erase sheet\): left \(only_folder\)$/);
  assert.ok(!/Old shows|CineHarbor\/TV/.test(ended.detail!), 'counts and fixed words only');
  assert.deepEqual(ended.broken, []);
  assert.equal(line({ 'disks.erase.plexRemove': plex({ phase: 'ended', end: 'done', afterRestart: true }) }).detail, 'the last Plex folder removal (the erase sheet): done (looked at after a restart)');
});
