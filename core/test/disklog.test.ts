// Disk health, step 1, the log watch (core/src/system/disklog.ts): the command, the reading of `--style compact`, the
// classifier, the poll and its cursor, the old search of the report, State now's line. A real database (Core's own
// migrations) for everything that writes rows; the Mac's log is a list of lines this file keeps, answered by stretch
// as `log show --start --end` answers. Made-up names only (Main, Second, Alder Disk 1000).
import './nodocker.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ch-disklog-'));
const { openDb } = await import('../src/db.ts');
const { StateStore } = await import('../src/discovery/candidates.ts');
const L = await import('../src/system/disklog.ts');
const S = await import('../src/system/diskwatchseam.ts');

const MIN = 60_000;
const { HOUR, T0, compact, world, attach, readUntil, events, polls, cursor, localMs } = await import('./disklogfakes.ts');
type Entry = import('./disklogfakes.ts').Entry;

// ---------------------------------------------------------------------------------------------------
// The command.

test("the log's command is `taskpolicy -b log show --start … --end … --style compact --predicate …` with the spec's predicate letter for letter, a 20,000 ms limit and no shell (the real builder and options)", async () => {
  const P =
    'process == "kernel" AND (sender == "IOStorageFamily" OR sender == "IOSCSIArchitectureModelFamily" OR sender == "IOSCSIBlockCommandsDevice" OR sender == "IOUSBMassStorageDriver" OR (sender == "IOUSBHostFamily" AND (eventMessage CONTAINS "terminateDevice" OR eventMessage CONTAINS "cableChangeOccurred")) OR (sender == "HFS" AND NOT eventMessage BEGINSWITH "hfs_mount:") OR eventMessage CONTAINS ": media error." OR eventMessage CONTAINS "hfs_mark_inconsistent: ")';
  const args = L.logArgv(T0 - 7 * MIN, T0 - 2 * MIN);
  assert.deepEqual(args, ['show', '--start', L.localStamp(T0 - 7 * MIN), '--end', L.localStamp(T0 - 2 * MIN), '--style', 'compact', '--predicate', P]);
  assert.match(args[2], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  const [file, argv] = S.macArgv('log', args, true);
  assert.equal(file, 'taskpolicy');
  assert.deepEqual(argv.slice(0, 3), ['-b', 'log', 'show']);
  const opts = S.macOptions({ limitMs: L.LIMIT_MS, background: true });
  assert.equal(opts.timeout, 20_000);
  assert.ok(Number.isInteger(opts.timeout));
  assert.equal(opts.shell, false);
  assert.equal(opts.killSignal, 'SIGKILL');
  // What the watch really hands its lane.
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  await m.w.tick();
  assert.equal(m.calls[0].cmd, 'log');
  assert.equal(m.calls[0].limitMs, 20_000);
  assert.equal(m.calls[0].background, true);
  assert.equal(m.calls[0].args.at(-1), P);
});

test('an apfs line is asked for only for a watched APFS disk, cut back to its whole disk; the Mac\'s own APFS disk is never asked for', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk7', under: ['disk7', 'disk7s2', 'disk8', 'disk8s1'], volume: 'VOL-MAIN', fs: 'apfs', first: T0 - 5 * HOUR });
  attach(m.db, { unit: 2, bsd: 'disk3', under: ['disk3', 'disk3s1'], volume: 'VOL-OWN', fs: 'apfs', first: T0 - 5 * HOUR });
  m.roles.set('VOL-MAIN', { watchedAs: 'library', label: 'Main', name: 'Main' });
  readUntil(m.state, T0 - 7 * MIN);
  await m.w.tick();
  const p = m.calls[0].args.at(-1)!;
  assert.ok(p.endsWith(' OR (sender == "apfs" AND (eventMessage CONTAINS "disk7")))'), p);
  assert.ok(!p.includes('disk3'));
  assert.equal(L.logPredicate([]).endsWith('"hfs_mark_inconsistent: ")'), true);
});

test("on a machine with no log tool a poll is \"missing\": the cursor does not move, nothing is stored, State now says \"not read whole since\" (the real runner)", { skip: process.platform === 'darwin' }, async () => {
  const db = openDb(':memory:');
  const state = new StateStore(db);
  const w = new L.DiskLog({ db, state, roles: () => new Map(), tell: async () => 'sent', log: () => {}, now: () => T0 });
  readUntil(state, T0 - 7 * MIN);
  await w.tick();
  const p = polls(db);
  assert.equal(p.length, 1);
  assert.equal(p[0].outcome, 'missing');
  assert.equal(cursor(state).readTo, T0 - 7 * MIN);
  assert.equal(cursor(state).failed, 1);
  assert.equal(events(db).length, 0);
  const line = L.diskLogLine(w.now(), T0, null, 'darwin');
  assert.match(line.state, /^not read whole since \d\d:\d\d UTC \(missing\)$/);
});

// ---------------------------------------------------------------------------------------------------
// Reading the answer.

test("the owner's real lines are read: the two journal lines of Nov 21 and the SCSI pair of Nov 22", () => {
  const text = [
    '2026-11-21 10:50:23.933 Df kernel[0:61700f] (HFS) jnl: disk8s1: write_journal_header: error writing the journal header!',
    '2026-11-21 10:50:23.933 Df kernel[0:616fed] (HFS) jnl: disk8s1: close: journal is invalid.  aborting outstanding transactions',
    '2026-11-22 03:12:44.101 Df kernel[0:7a01] (IOSCSIArchitectureModelFamily) [Alder Disk 1000] I/O error! opcode 0x28, Service response 0x02, Task status 0x02, Sense Data 0x02, 0x04, 0x01',
    '2026-11-22 03:12:44.102 Df kernel[0:7a01] (IOSCSIBlockCommandsDevice) [Alder Disk 1000]: I/O error [0xe00002d8] dir 0x1 lba 0x0 count 0x1, retry 1 ...',
  ].join('\n');
  const p = L.parseCompact(text);
  assert.equal(p.lines.length, 4);
  const k = p.lines.map((l) => L.classify(l.sender, l.words));
  assert.deepEqual(k.map((c) => c.kind), ['journal', 'journal', 'wake', 'wake']);
  assert.equal(k[0].bsd, 'disk8s1');
  assert.equal(k[2].product, 'Alder Disk 1000');
  assert.equal(p.lines[0].at, new Date(2026, 10, 21, 10, 50, 23, 933).getTime());
  assert.equal(p.lines[2].sender, 'IOSCSIArchitectureModelFamily');
});

test('a header line and a line that carries on from the one before are not records', () => {
  const text = ['Timestamp               Ty Process[PID:TID]', '2026-11-20 08:01:30.556 E  kernel[0:3c1] (IOStorageFamily) disk5: I/O error.', '   carried on here', '2026-11-20 08:01:31.000 E  kernel[0:3c1] no sender here'].join('\n');
  const p = L.parseCompact(text);
  assert.equal(p.header, 1);
  assert.equal(p.lines.length, 2);
  assert.ok(p.lines[0].words.endsWith('carried on here'));
  assert.equal(p.lines[1].sender, '?');
  assert.equal(L.classify('?', p.lines[1].words).kind, 'unread');
});

test('a media error line and a damage line from another sender than the expected one are still read; the sender is kept in the event for the report', () => {
  const a = L.classify('IOBlockStorageDriver', 'disk8s2: media error.');
  assert.equal(a.kind, 'media');
  assert.equal(a.bsd, 'disk8s2');
  assert.deepEqual(a.detail, { s: 'IOBlockStorageDriver' });
  const b = L.classify('apfs', 'hfs_mark_inconsistent: Runtime corruption detected on Second, fsck will be forced on next mount.');
  assert.equal(b.kind, 'fs-damage');
  assert.equal(b.volName, 'Second');
  assert.deepEqual(b.detail, { why: 'runtime', s: 'apfs' });
  assert.equal(L.classify('we ird', 'disk2: media error.').detail.s, 'other');
});

test('the words of a disk leaving are a drop; "device is not ready" and the SCSI pair with sense 02, 04, 01 are a wake-up, not an error', () => {
  for (const w of ['media is not present', 'device is offline', 'no such device', 'device/channel is not attached', 'device is without power']) assert.equal(L.classify('IOStorageFamily', `disk6: ${w}.`).kind, 'drop', w);
  assert.equal(L.classify('IOStorageFamily', 'disk6: device is not ready.').kind, 'wake');
  assert.equal(L.classify('IOStorageFamily', 'disk6: I/O error.').kind, 'io-error');
  assert.equal(L.classify('IOStorageFamily', 'disk6: I/O timeout.').kind, 'bus');
  const other = L.classify('IOStorageFamily', 'disk6: device is busy.');
  assert.equal(other.kind, 'storage-other');
  assert.deepEqual(other.detail, { w: 'device is busy' });
});

test('"failed to roll back", "failed to complete operation" and "fsck requested" are stored as their own kinds; "unmount initiated" and "mounted" are notes with their device', () => {
  assert.deepEqual(L.classify('HFS', "hfs_mark_inconsistent: Failed to roll back; volume `Second' might be inconsistent; fsck will be forced on next mount.").detail, { why: 'rollback', s: 'HFS' });
  assert.deepEqual(L.classify('HFS', "hfs_mark_inconsistent: Failed to complete operation; volume `Second' might be inconsistent; fsck will be forced on next mount.").detail, { why: 'incomplete', s: 'HFS' });
  assert.equal(L.classify('HFS', "hfs_mark_inconsistent: fsck requested for `Second'; fsck will be forced on next mount.").kind, 'fsck-asked');
  const u = L.classify('HFS', 'hfs: unmount initiated on Second on device disk6s2');
  assert.equal(u.kind, 'mount-note');
  assert.equal(u.bsd, 'disk6s2');
  assert.deepEqual(u.detail, { what: 'unmount' });
  const mo = L.classify('HFS', 'hfs: mounted Second on device /dev/disk6s2');
  assert.equal(mo.bsd, 'disk6s2');
  assert.deepEqual(mo.detail, { what: 'mounted' });
  // A device it cannot read: the volume's name ties it.
  assert.equal(L.classify('HFS', 'hfs: mounted Second on device somewhere').volName, 'Second');
  assert.equal(L.classify('HFS', 'jnl: disk6s2: replay_journal: from: 1 to: 2').kind, 'unclean-end');
});

test('a SCSI line with other numbers keeps its numbers; a USB line keeps its place, and only one of a kind not read keeps its masked shape', () => {
  const s = L.classify('IOSCSIBlockCommandsDevice', '[Alder Disk 1000] I/O error! Sense Data 0x03, 0x11, 0x00');
  assert.equal(s.kind, 'scsi');
  assert.deepEqual(s.detail, { sense: ['0x03', '0x11', '0x00'] });
  const r = L.classify('IOSCSIArchitectureModelFamily', '[Alder Disk 1000]: I/O error [0xE00002CA] dir 0x1');
  assert.deepEqual(r.detail, { ret: '0xe00002ca' });
  const u = L.classify('IOUSBHostFamily', 'AlderBridge@02130000: IOUSBHostDevice::terminateDevice: device detached');
  assert.equal(u.kind, 'usb-note');
  assert.equal(u.location, 0x02130000);
  assert.deepEqual(u.detail, { what: 'terminate' });
  assert.ok(!u.shape, 'a device that left the bus is a kind that is read');
  const o = L.classify('IOUSBHostFamily', 'AlderBridge@02130000: IOUSBHostDevice::enumerate: something new');
  assert.deepEqual(o.detail, { what: 'other' });
  assert.ok(o.shape);
});

test('a line that fits no row leaves only its masked shape: a product, a volume name and a serial never reach it', () => {
  const words = 'AlderBridge@02130000: Birch_Photos "Cedar Vacation" `Second\' serial WD-WX12A3456789 [Alder Disk 1000] reset 0x1f 12345678';
  const shape = L.shapeOf(words);
  for (const leak of ['Alder', 'Birch', 'Cedar', 'Vacation', 'Second', 'WX12A3456789', 'WD']) assert.ok(!shape.includes(leak), `${leak} in ${shape}`);
  assert.match(shape, /reset 0x1f #/);
  assert.ok(shape.length <= 160);
  // A function name of Apple's code at the start stays; a device name stays.
  assert.equal(L.shapeOf('IOUSBHostDevice::terminateDevice: disk6 gone'), 'IOUSBHostDevice::terminateDevice: disk6 w');
});

test('the stretch is written in the Mac\'s local time; within three hours of a clock change it is asked an hour wider', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Europe/Berlin';
  try {
    // 2026-10-25 01:00 UTC is 03:00 summer time going back to 02:00 in Berlin.
    const change = Date.UTC(2026, 9, 25, 1, 0, 0);
    assert.equal(L.localStamp(Date.UTC(2026, 10, 23, 12, 0, 0)), '2026-11-23 13:00:00');
    assert.ok(L.clockChangeNear(change - HOUR, change - 30 * MIN));
    assert.ok(!L.clockChangeNear(change - 10 * HOUR, change - 9 * HOUR));
    const m = world({ now: change + 10 * MIN });
    readUntil(m.state, change + 3 * MIN);
    await m.w.tick();
    const a = m.calls[0].args;
    // from = readTo − 2 min, one hour earlier.
    assert.equal(a[2], L.localStamp(change + MIN - HOUR));
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

// ---------------------------------------------------------------------------------------------------
// The poll.

test('a stretch ends two minutes before now and reads the two minutes before it again; a line readable only after its stretch was read is read by the next poll, stored once, and counted as late', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  // A line stamped at T0 − 3 min that the log makes readable only at T0 + 1 min.
  m.log.push({ at: T0 - 3 * MIN, sender: 'IOStorageFamily', words: 'disk9: I/O error.', readable: T0 + MIN });
  await m.w.tick();
  assert.equal(m.calls[0].args[2], L.localStamp(T0 - 9 * MIN));
  assert.equal(m.calls[0].args[4], L.localStamp(T0 - 2 * MIN));
  assert.equal(cursor(m.state).readTo, T0 - 2 * MIN);
  assert.equal(events(m.db).length, 0);
  m.clock.now = T0 + 5 * MIN;
  await m.w.tick();
  const e = events(m.db);
  assert.equal(e.length, 1);
  assert.equal(e[0].kind, 'io-error');
  assert.equal(polls(m.db)[1].late, 1);
  m.clock.now = T0 + 10 * MIN;
  await m.w.tick();
  assert.equal(events(m.db)[0].n, 1, 'read again in the overlap, stored once');
});

test('near a clock change the hour asked again is not counted again: one line is one count, and no poll after the first finds it fresh or late', async () => {
  const tz = process.env.TZ;
  process.env.TZ = 'Asia/Jerusalem';
  try {
    // 2026-10-25 02:00 summer time goes back to 01:00: 2026-10-24 23:00 UTC.
    const change = Date.UTC(2026, 9, 24, 23, 0, 0);
    // The first polls are more than three hours before the change (asked as usual); the later ones are asked an hour wider.
    const start = change - 3 * HOUR - 20 * MIN;
    const m = world({ now: start });
    readUntil(m.state, start - 30 * MIN);
    m.log.push({ at: start - 15 * MIN, sender: 'IOStorageFamily', words: 'disk8: I/O error.' });
    for (let t = start; t <= start + 70 * MIN; t += 5 * MIN) {
      m.clock.now = t;
      await m.w.tick();
    }
    assert.ok(m.calls.some((c) => L.clockChangeNear(localMs(c.args[2]), localMs(c.args[4]))), 'some stretches were asked an hour wider');
    const e = events(m.db);
    assert.equal(e.length, 1);
    assert.equal(e[0].n, 1, 'the line is counted once');
    const p = polls(m.db);
    assert.equal(p[0].fresh, 1);
    for (const q of p.slice(1)) {
      assert.equal(q.fresh, 0, `poll ${q.from_at}..${q.to_at} found it fresh again`);
      assert.equal(q.late, 0);
    }
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test('a line seen in two polls is stored once', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 3 * MIN + 500, sender: 'IOStorageFamily', words: 'disk9: device is not ready.' });
  await m.w.tick();
  m.clock.now = T0 + 5 * MIN;
  await m.w.tick();
  assert.equal(events(m.db).length, 1);
  assert.equal(events(m.db)[0].n, 1);
  assert.equal(polls(m.db)[1].fresh, 0);
  assert.equal(polls(m.db)[1].lines, 1);
});

test('a storm of more than 5,000 lines in the two minutes read again counts no line twice', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  // 6,000 lines in the last minute of the stretch, two per millisecond stamp now and then.
  for (let i = 0; i < 6000; i++) m.log.push({ at: T0 - 3 * MIN + Math.floor(i / 2) * 10, sender: 'IOStorageFamily', words: 'disk9: media is not present.', thread: i.toString(16) });
  await m.w.tick();
  const c = cursor(m.state);
  assert.ok(c.tail.length <= L.TAIL_MAX);
  assert.ok(c.tailFrom !== null);
  m.clock.now = T0 + 5 * MIN;
  await m.w.tick();
  const n = events(m.db).reduce((a, e) => a + e.n, 0);
  assert.equal(n, 6000);
});

test('the words of a disk leaving, forty of them in one minute, are one row that counts forty', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  const base = Math.floor((T0 - 5 * MIN) / MIN) * MIN;
  for (let i = 0; i < 40; i++) m.log.push({ at: base + i * 100, sender: 'IOStorageFamily', words: 'disk9: media is not present.', thread: (i + 0x100).toString(16) });
  await m.w.tick();
  const e = events(m.db);
  assert.equal(e.length, 1);
  assert.equal(e[0].kind, 'drop');
  assert.equal(e[0].n, 40);
});

test('a poll cut by its limit moves nothing forward and stores nothing; the stretch is asked again, half as long', async () => {
  let cut = true;
  const m = world({ answer: (args, o) => (cut ? { ok: false, why: 'cut', ms: o.limitMs } : m.fromLog(args, o)) });
  readUntil(m.state, T0 - 40 * MIN);
  m.log.push({ at: T0 - 30 * MIN, sender: 'IOStorageFamily', words: 'disk9: I/O error.' });
  await m.w.tick();
  assert.equal(polls(m.db)[0].outcome, 'cut');
  assert.equal(cursor(m.state).readTo, T0 - 40 * MIN);
  assert.equal(cursor(m.state).span, 15 * MIN);
  assert.equal(events(m.db).length, 0);
  cut = false;
  m.clock.now = T0 + 5 * MIN;
  await m.w.tick();
  assert.equal(events(m.db).length, 1);
  const p = polls(m.db);
  assert.equal(p[1].to_at - (T0 - 40 * MIN), 15 * MIN, 'the next stretch is half as long');
});

test('a stretch cut every time is halved until it is read, and a minute that still cannot be read becomes a gap; the watch never stays in one place', async () => {
  const m = world({ answer: (_a, o) => ({ ok: false, why: 'cut', ms: o.limitMs }) });
  readUntil(m.state, T0 - 3 * HOUR);
  const start = cursor(m.state).readTo;
  for (let i = 0; i < 20; i++) {
    m.clock.now += 16 * MIN;
    await m.w.tick();
  }
  const gaps = events(m.db).filter((e) => e.kind === 'gap');
  assert.ok(gaps.length >= 1, 'a gap was recorded');
  assert.ok(cursor(m.state).readTo > start, 'the watch moved on');
  assert.ok(polls(m.db).some((p) => p.outcome === 'cut'));
});

test('three polls in a row that were not whole: a longer limit and a longer pause, until one is whole', async () => {
  let fail = true;
  const m = world({ answer: (args, o) => (fail ? { ok: false, why: 'failed', ms: 100, code: 64, said: 'log: error: bad "Second"' } : m.fromLog(args, o)) });
  readUntil(m.state, T0 - 7 * MIN);
  for (let i = 0; i < 3; i++) {
    await m.w.tick();
    m.clock.now += 5 * MIN;
  }
  const c = cursor(m.state);
  assert.equal(c.failed, 3);
  assert.equal(c.nextAt! - (m.clock.now - 5 * MIN), 15 * MIN);
  const before = m.calls.length;
  await m.w.tick();
  assert.equal(m.calls.length, before, 'nothing asked during the pause');
  m.clock.now = c.nextAt! + 1;
  fail = false;
  await m.w.tick();
  assert.equal(m.calls.at(-1)!.limitMs, 60_000, 'the longer limit');
  assert.equal(cursor(m.state).failed, 0);
  assert.equal(polls(m.db)[0].said, 'log: error: bad …', 'the tool\'s words, masked');
  assert.equal(polls(m.db)[0].exit_code, 64);
});

test('an answer too long halves the stretch; a minute still too long becomes a recorded gap and the watch moves on', async () => {
  const m = world({ answer: () => ({ ok: false, why: 'too-big', ms: 3000 }) });
  readUntil(m.state, T0 - 40 * MIN);
  for (let i = 0; i < 8; i++) {
    await m.w.tick();
    m.clock.now += 16 * MIN;
  }
  assert.ok(events(m.db).some((e) => e.kind === 'gap'));
  assert.ok(cursor(m.state).readTo > T0 - 40 * MIN);
});

test('a day that could not be read is a recorded gap, never quiet', async () => {
  const m = world();
  readUntil(m.state, T0 - 30 * HOUR);
  await m.w.tick();
  const gap = events(m.db).find((e) => e.kind === 'gap')!;
  assert.ok(gap);
  assert.deepEqual(JSON.parse(gap.detail!).from, T0 - 30 * HOUR);
  assert.ok(cursor(m.state).readTo >= T0 - 24 * HOUR);
  assert.match(L.diskLogLine(m.w.now(), T0, null, 'darwin').broken.join(), /a gap was recorded/);
});

test('no poll runs during a viewing; the stretch that waited is read afterwards in half-hour pieces, oldest first, each saved when whole', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  m.state.set('viewing.state', { on: true, since: T0 - 10 * MIN });
  await m.w.tick();
  assert.equal(m.calls.length, 0);
  const held = m.db.prepare("SELECT held, runs FROM disk_reader_hours WHERE reader = 'log'").get() as { held: number; runs: number };
  assert.deepEqual({ ...held }, { held: 1, runs: 0 });
  assert.match(L.diskLogLine(m.w.now(), T0, null, 'darwin').state, /^held: somebody is watching/);
  m.clock.now = T0 + 2 * HOUR;
  m.state.set('viewing.state', { on: false });
  await m.w.tick();
  const p = polls(m.db).filter((x) => x.outcome === 'whole');
  assert.ok(p.length >= 4);
  for (let i = 1; i < p.length; i++) assert.ok(p[i].to_at > p[i - 1].to_at, 'oldest first');
  assert.ok(p.every((x) => x.to_at - x.from_at <= 32 * MIN));
});

test('a viewing that starts between two pieces stops the catch-up', async () => {
  let n = 0;
  const m = world({
    answer: (args, o) => {
      if (++n === 2) m.state.set('viewing.state', { on: true, since: m.clock.now });
      return m.fromLog(args, o);
    },
  });
  readUntil(m.state, T0 - 3 * HOUR);
  await m.w.tick();
  assert.equal(m.calls.length, 2);
  assert.ok(cursor(m.state).readTo < T0 - HOUR);
});

test('one poll at a time: a turn that comes while one runs starts nothing', async () => {
  let release!: () => void;
  const m = world({ answer: (args, o) => new Promise((r) => (release = () => r(m.fromLog(args, o) as never))) });
  readUntil(m.state, T0 - 7 * MIN);
  const a = m.w.tick();
  await new Promise((r) => setImmediate(r));
  await m.w.tick();
  assert.equal(m.calls.length, 1);
  release();
  await a;
});

test('the lines and the cursor are saved together or not at all (a throw in the middle)', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'IOStorageFamily', words: 'disk9: I/O error.' });
  const real = m.state.set.bind(m.state);
  m.state.set = (k: string, v: unknown) => {
    if (k === S.LOG_CURSOR_KEY) throw new Error('disk full');
    real(k, v);
  };
  await assert.rejects(m.w.tick(), /disk full/);
  m.state.set = real;
  assert.equal(events(m.db).length, 0);
  assert.equal(polls(m.db).length, 0);
  assert.equal(cursor(m.state).readTo, T0 - 7 * MIN);
});

test('the lines by sender, outside their stretch and late survive a restart of Core (a real database)', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dl-')), 'c.db');
  const run = async (now: number, add: Entry[]) => {
    const db = openDb(file);
    const state = new StateStore(db);
    const lines = add;
    const w = new L.DiskLog({
      db,
      state,
      roles: () => new Map(),
      tell: async () => 'sent',
      log: () => {},
      now: () => now,
      run: async (_l, _c, args) => {
        const from = localMs(args[2]);
        const to = localMs(args[4]) + 999;
        return { ok: true, stdout: lines.filter((e) => e.at >= from && e.at <= to).map(compact).join('\n') + `\n${compact({ at: to + HOUR * 5, sender: 'HFS', words: 'x' })}`, ms: 10 };
      },
    });
    if (!state.get(S.LOG_CURSOR_KEY)) readUntil(state, now - 7 * MIN);
    await w.tick();
    const out = w.report({ oldSearch: async () => 'old: skipped' });
    const text = (await out).errors;
    db.close();
    return text;
  };
  await run(T0, [{ at: T0 - 4 * MIN, sender: 'HFS', words: 'jnl: disk9s1: replay_journal: from 1' }]);
  const text = await run(T0 + 5 * MIN, [{ at: T0 + MIN, sender: 'IOUSBHostFamily', words: 'Port@01100000: cableChangeOccurred' }]);
  assert.match(text, /lines in 24 hours by sender: IOStorageFamily 0 · HFS 3 · IOUSBHostFamily 1 /);
  // HFS: the one real line and the two stamped five hours outside their stretch (kept, and counted as outside).
  assert.match(text, /outside their stretch 2/);
});

test('"media error" is tied to the disk that had that device name at that moment, also after the disk came back under another number', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk8', volume: 'VOL-SECOND', first: T0 - 5 * HOUR, ended: T0 - HOUR });
  const now = attach(m.db, { unit: 2, bsd: 'disk8', volume: 'VOL-OTHER', first: T0 - HOUR + MIN });
  attach(m.db, { unit: 1, bsd: 'disk9', volume: 'VOL-SECOND', first: T0 - HOUR + MIN });
  readUntil(m.state, T0 - 3 * HOUR);
  m.log.push({ at: T0 - 2 * HOUR, sender: 'IOStorageFamily', words: 'disk8s2: media error.' });
  m.log.push({ at: T0 - 5 * MIN, sender: 'IOStorageFamily', words: 'disk8s2: media error.' });
  await m.w.tick();
  const e = events(m.db).filter((x) => x.kind === 'media');
  assert.equal(e[0].unit_id, 1);
  assert.equal(e[0].volume_id, 'VOL-SECOND');
  assert.equal(e[1].attach_id, now);
  assert.equal(e[1].unit_id, 2);
});

test('the file system\'s damage line finds its disk by the volume\'s name, through the name\'s key', async () => {
  const m = world();
  attach(m.db, { unit: 3, bsd: 'disk6', volume: 'VOL-SECOND', name: 'Second', first: T0 - 5 * HOUR });
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'HFS', words: 'hfs_mark_inconsistent: Runtime corruption detected on Second, fsck will be forced on next mount.' });
  await m.w.tick();
  const e = events(m.db)[0];
  assert.equal(e.kind, 'fs-damage');
  assert.equal(e.volume_id, 'VOL-SECOND');
  assert.ok(!e.fold.includes('Second'));
});

test('a SCSI line is tied only when one attached disk has that product; with two it is tied to none and keeps the product\'s key', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk5', volume: 'V1', first: T0 - 5 * HOUR, products: ['Alder Disk 1000'] });
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'IOSCSIBlockCommandsDevice', words: '[Alder Disk 1000] I/O error! Sense Data 0x03, 0x11, 0x00' });
  await m.w.tick();
  assert.equal(events(m.db)[0].unit_id, 1);
  attach(m.db, { unit: 2, bsd: 'disk6', volume: 'V2', first: T0 - 5 * HOUR, products: ['Alder Disk 1000'] });
  m.clock.now += 5 * MIN;
  m.log.push({ at: T0 + MIN, sender: 'IOSCSIBlockCommandsDevice', words: '[Alder Disk 1000] I/O error! Sense Data 0x03, 0x11, 0x00' });
  await m.w.tick();
  const two = events(m.db)[1];
  assert.equal(two.unit_id, null);
  assert.ok(two.fold.includes(`p:${S.key16('Alder Disk 1000')}`));
  // Marked in State now as a kind not read before.
  assert.match(L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin').broken.join(), /a kind not read before: .*scsi/);
});

test('an apfs line of a device no watched disk had, and `disk70` for `disk7`, are kept only as shapes', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk7', under: ['disk7', 'disk7s2'], volume: 'V1', fs: 'apfs', first: T0 - 5 * HOUR });
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'apfs', words: 'apfs_vfsop_sync: disk70s1 sync failed' });
  m.log.push({ at: T0 - 4 * MIN + 1, sender: 'apfs', words: 'apfs_vfsop_sync: disk7s2 sync failed' });
  await m.w.tick();
  const e = events(m.db);
  assert.deepEqual(e.map((x) => x.kind).sort(), ['apfs-note', 'unread']);
  assert.equal(e.find((x) => x.kind === 'apfs-note')!.unit_id, 1);
  const shapes = m.db.prepare('SELECT * FROM disk_log_shapes').all() as { shape: string; tied: number }[];
  assert.equal(shapes.length, 2);
});

test('a USB line of a place that carries no disk is counted as another device\'s and tied to nothing', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk5', volume: 'V1', first: T0 - 5 * HOUR, location: 0x01100000 });
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'IOUSBHostFamily', words: 'Keyboard@02200000: IOUSBHostDevice::terminateDevice: gone' });
  m.log.push({ at: T0 - 4 * MIN + 5, sender: 'IOUSBHostFamily', words: 'Bridge@01100000: IOUSBHostDevice::terminateDevice: gone' });
  await m.w.tick();
  const e = events(m.db);
  assert.equal(e.find((x) => x.fold.includes('l:'))!.unit_id, null);
  assert.equal(e.find((x) => x.fold.includes('|a'))!.unit_id, 1);
  const now = m.w.now();
  assert.equal(now.otherUsb24, 1);
  assert.match(L.diskLogLine(now, T0, null, 'darwin').detail!, /usb-note 2 \(1 of other USB devices; a watched disk left the USB bus 1\)/);
});

test('a library disk pulled off the USB bus is named in plain words, not flagged as a kind not read before', async () => {
  // Nov 26: the Mac's line for a disk that left the USB bus (its masked shape "w::terminateDevice: …", tied to the
  // disk) was marked "!! a kind not read before (a new shape tied to a disk)". Its kind is read: a USB device left.
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk5', volume: 'V1', first: T0 - 5 * HOUR, location: 0x01100000 });
  readUntil(m.state, T0 - 7 * MIN);
  m.log.push({ at: T0 - 4 * MIN, sender: 'IOUSBHostFamily', words: 'Port-1-2@01100000: IOUSBHostDevice::terminateDevice: device 0x1234/5678/0001 (Alder Bridge 25A1): device terminated' });
  m.log.push({ at: T0 - 4 * MIN + 3, sender: 'IOUSBMassStorageDriver', words: 'USB device #5 - Alder Bridge 25A1 - detected termination of interfaceNub, port 1, device is gone' });
  await m.w.tick();
  const now = m.w.now();
  const line = L.diskLogLine(now, T0, null, 'darwin');
  assert.ok(!line.broken.some((b) => /a kind not read before/.test(b)), line.broken.join('; '));
  assert.deepEqual(m.db.prepare('SELECT * FROM disk_log_shapes').all(), [], 'a line whose kind is read is not kept as an unread shape');
  assert.equal(now.leftBus24, 1);
  assert.match(line.detail!, /a watched disk left the USB bus 1/);
  // A USB line of a kind not read stays a shape, and tied to a disk it is still marked.
  m.clock.now += 5 * MIN;
  m.log.push({ at: T0 + MIN, sender: 'IOUSBHostFamily', words: 'Port-1-2@01100000: IOUSBHostDevice::enumerate: something new' });
  await m.w.tick();
  assert.match(L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin').broken.join(), /a kind not read before: .*a new shape tied to a disk/);
});

test('a storm of lines folds by the hour after 2,000 rows in a day', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  const day = Math.floor(T0 / 86_400_000) * 86_400_000;
  const ins = m.db.prepare("INSERT INTO disk_events (at, last_at, kind, source, n, fold) VALUES (?, ?, 'wake', 'log', 1, ?)");
  for (let i = 0; i < L.DAY_ROWS_MAX; i++) ins.run(day + i, day + i, `filler|${i}`);
  for (let i = 0; i < 3; i++) m.log.push({ at: T0 - 6 * MIN + i * MIN, sender: 'IOStorageFamily', words: 'disk9: I/O error.' });
  await m.w.tick();
  const e = events(m.db).filter((x) => x.kind === 'io-error');
  assert.equal(e.length, 1);
  assert.equal(e[0].n, 3);
  assert.match(e[0].fold, /\|h\d+$/);
});

// ---------------------------------------------------------------------------------------------------
// The old search, the reach probes, the report, State now.

test('the old search: cut after its limit it prints "cut after 30 s: not known", and "none" only for a whole empty answer (the real runner with a program that hangs)', async () => {
  // The real lane, a real program that hangs, a short limit (the real 30 s would make the test slow).
  const lane = new S.MacLane('test-old');
  const hung = await lane.run('sleep', ['5'], { limitMs: 300 });
  assert.equal(hung.ok, false);
  assert.match(L.oldSearchWords(hung, L.OLD_LIMIT_MS), /^cut after 30 s: not known$/);
  // Today's code printed "none" for exactly this: a search killed at its limit with nothing on stdout.
  assert.notEqual(L.oldSearchWords(hung, L.OLD_LIMIT_MS), 'none');
  assert.equal(L.oldSearchWords({ ok: true, stdout: 'Timestamp Ty Process\n', ms: 3 }, L.OLD_LIMIT_MS), 'none');
  assert.equal(L.oldSearchWords({ ok: false, why: 'missing', ms: 1 }, L.OLD_LIMIT_MS), 'the log tool is not on this machine: not known');
  assert.equal(L.oldSearchWords({ ok: false, why: 'failed', ms: 1, code: 64 }, L.OLD_LIMIT_MS), 'failed (exit code 64): not known');
  // Its lines are never printed: counts by sender only.
  const words = L.oldSearchWords({ ok: true, stdout: [compact({ at: T0, sender: 'apfs', words: 'Second volume error' }), compact({ at: T0, sender: 'apfs', words: 'x' }), compact({ at: T0, sender: 'IOUSBHostFamily', words: 'y' })].join('\n'), ms: 3 }, 30_000);
  assert.equal(words, '3 line(s) (apfs 2, IOUSBHostFamily 1)');
  // Its command: today's predicate, unchanged, at background priority, with a whole-number limit.
  const m = world({ answer: () => ({ ok: false, why: 'cut', ms: 30_000 }) });
  const line = await m.w.oldSearch(() => 1);
  assert.equal(m.calls[0].lane, 'log-old');
  assert.deepEqual(m.calls[0].args.slice(0, 3), ['show', '--last', '2h']);
  assert.equal(m.calls[0].limitMs, 30_000);
  assert.equal(m.calls[0].background, true);
  assert.equal(line, 'the old search of this section, for comparison (last 2 hours): cut after 30 s: not known; the new one in the same 2 hours: 1 line(s)');
});

test('the old search is not run during a viewing', async () => {
  const m = world();
  m.state.set('viewing.state', { on: true, since: T0 - MIN });
  assert.match(await m.w.oldSearch(() => 0), /not run: somebody is watching/);
  assert.equal(m.calls.length, 0);
});

test('the reach probes run once a day, only count, and a failed one prints its reason', async () => {
  let n = 0;
  const m = world({
    answer: (args, o) => {
      const p = args.at(-1);
      if (p === 'process == "kernel"') {
        n++;
        if (n === 3) return { ok: false, why: 'failed', ms: 5, code: 1 };
        return { ok: true, stdout: [compact({ at: T0, sender: 'x', words: 'a' }), compact({ at: T0, sender: 'x', words: 'b' })].join('\n'), ms: 5 };
      }
      return m.fromLog(args, o);
    },
  });
  readUntil(m.state, T0 - 7 * MIN, { reachAt: null });
  await m.w.tick();
  assert.equal(n, 4);
  const r = cursor(m.state).reach!;
  assert.deepEqual([r.now10m, r.h24, r.h48, r.h96], [2, 2, 'failed (exit code 1)', 2]);
  m.clock.now += 5 * MIN;
  await m.w.tick();
  assert.equal(n, 4, 'not again the same day');
  const rep = await m.w.report({ oldSearch: async () => 'old' });
  assert.match(rep.errors, /how far back the log reaches \(asked .*\): the last 10 minutes 2 lines · a minute 24 hours ago 2 lines · 48 hours ago failed \(exit code 1\) · 96 hours ago 2 lines/);
});

test('a fixture full of names, products and serials leaves none of them in any table, in State now or in the report', async () => {
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk6', volume: 'VOL-SECOND', name: 'Birch Photos', first: T0 - 5 * HOUR, products: ['Alder Disk 1000'] });
  m.roles.set('VOL-SECOND', { watchedAs: 'library', label: 'disk 2', name: 'Birch Photos' });
  readUntil(m.state, T0 - 7 * MIN);
  const add = (words: string, sender = 'HFS') => m.log.push({ at: T0 - 4 * MIN + m.log.length, sender, words, thread: (m.log.length + 0x200).toString(16) });
  add('hfs: mounted Birch Photos on device somewhere');
  add('hfs_mark_inconsistent: Runtime corruption detected on Birch Photos, fsck will be forced on next mount.');
  add('[Alder Disk 1000] I/O error! Sense Data 0x03, 0x11, 0x00 serial WX12A3456789', 'IOSCSIBlockCommandsDevice');
  add('Cedar Phone@02200000 serial WX12A3456789: IOUSBHostDevice::terminateDevice', 'IOUSBHostFamily');
  add('Birch Photos is odd WX12A3456789');
  await m.w.tick();
  const dump = JSON.stringify([
    m.db.prepare('SELECT * FROM disk_events').all(),
    m.db.prepare('SELECT * FROM disk_log_shapes').all(),
    m.db.prepare('SELECT * FROM disk_log_polls').all(),
    m.db.prepare('SELECT * FROM disk_told').all(),
    m.state.get(S.LOG_CURSOR_KEY),
    L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin'),
    await m.w.report({ oldSearch: async () => 'old' }),
  ]);
  for (const leak of ['Birch', 'Photos', 'Alder', 'Cedar', 'WX12A3456789']) assert.ok(!dump.includes(leak), leak);
  // The volume's id is stored (it is how a role is found), and never printed.
  const printed = JSON.stringify([L.diskLogLine(m.w.now(), m.clock.now, null, 'darwin'), await m.w.report({ oldSearch: async () => 'old' })]);
  assert.ok(!printed.includes('VOL-SECOND'));
});

test('State now: "not running (not a Mac)" off a Mac with no mark; a start that threw is marked', () => {
  assert.deepEqual(L.diskLogLine(undefined, T0, null, 'linux'), { machine: 'Disk health: log', state: 'not running (not a Mac)', broken: [] });
  assert.deepEqual(L.diskLogLine(undefined, T0, 'no such table: disk_log_polls', 'darwin').broken, ['not running (no such table: disk_log_polls)']);
});

test('a database without step 1\'s tables still starts Core: the start gives a stop that does nothing and says why', () => {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const logs: string[] = [];
  const stop = L.startDiskLog({ db, state: { get: () => null, set: () => {} }, roles: () => new Map(), tell: async () => 'sent', log: (x) => logs.push(x) });
  stop();
  assert.equal(L.diskLog.instance, null);
  assert.match(L.diskLogStart.error ?? '', /no such table/);
  assert.match(logs[0], /not started/);
  L.diskLogStart.error = null;
});

test("each `!!` of State now's log line is reached", async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  const base = m.w.now();
  const line = (o: Partial<import('../src/system/disklog.ts').DiskLogNow>, now = T0) => L.diskLogLine({ ...base, ...o }, now, null, 'darwin').broken.join(' | ');
  assert.equal(line({}), '');
  assert.match(line({ lastWholeAt: T0 - 70 * MIN, startedAt: T0 - 3 * HOUR, cursor: { ...base.cursor!, failed: 4, why: 'cut' } }), /the log was not read whole for 70 minutes \(cut\)/);
  // Held time is not counted.
  assert.equal(line({ lastWholeAt: T0 - 70 * MIN, startedAt: T0 - 3 * HOUR, heldMs: 30 * MIN }), '');
  assert.match(line({ ms1h: 200_000 }), /the log reads cost 200 s in the last hour/);
  assert.match(line({ gaps24: 1 }), /the watch has been blind for a day/);
  assert.match(line({ newKinds: ['scsi ×1'] }), /a kind not read before: 1 line\(s\) in 24 hours \(scsi ×1\)/);
  assert.match(line({ waitingMin: 31 }), /a certain sign has waited 31 minutes to be judged/);
  assert.match(line({ countedNoLine: 1 }), /a sign that counted has no line/);
  assert.match(line({ owedMin: 45 }), /a message about a disk is owed for 45 minutes/);
  assert.match(line({ signError: 'no such table: disk_told' }), /the Home line of disk signs could not be read: no such table: disk_told/);
  assert.match(line({ stuckMin: 3 }), /a reader's program has not ended 3 minutes after it was killed/);
  // From the real tables: a damage line of another kind than "runtime" is marked for a day.
  m.log.push({ at: T0 - 4 * MIN, sender: 'HFS', words: "hfs_mark_inconsistent: Failed to roll back; volume `Second' might be inconsistent; fsck will be forced on next mount." });
  await m.w.tick();
  assert.match(L.diskLogLine(m.w.now(), T0, null, 'darwin').broken.join(), /fs-damage other than runtime ×1/);
});

test('rows past their time are dropped by their writer (polls after 3 days, shapes 30 days after the last), never a told line', async () => {
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  m.db.prepare("INSERT INTO disk_log_polls (started_at, from_at, to_at, outcome, ms) VALUES (?, 0, 0, 'whole', 1)").run(T0 - 4 * 86_400_000);
  m.db.prepare('INSERT INTO disk_log_shapes (sender, shape, n, first_at, last_at) VALUES (?, ?, 1, ?, ?)').run('HFS', 'w', T0 - 40 * 86_400_000, T0 - 31 * 86_400_000);
  m.db.prepare("INSERT INTO disk_told (volume_id, class, first_at, last_at, n, shown_from, telegram) VALUES ('V', 'surface', 1, 1, 1, 1, 'sent')").run();
  await m.w.tick();
  assert.equal(polls(m.db).filter((p) => p.from_at === 0).length, 0);
  assert.equal((m.db.prepare('SELECT count(*) AS n FROM disk_log_shapes').get() as { n: number }).n, 0);
  assert.equal((m.db.prepare('SELECT count(*) AS n FROM disk_told').get() as { n: number }).n, 1);
});

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test("the report's two sections: \"(not running: not a Mac)\" with no watch; with one, its lines and the old search's line from the report's own dependency", { skip: process.platform === 'darwin' }, async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const db = openDb(':memory:');
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const build = (diskLogOld?: () => Promise<string>) =>
    buildDiagnostics({
      settings: new SettingsStore(db),
      secrets: new SecretsStore(db),
      state: new StateStore(db),
      stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
      updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
      organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
      appleTvs: async () => '',
      memoryPs: async () => '',
      ...(diskLogOld ? { diskLogOld } : {}),
    });
  const section = (text: string, title: string) => text.split(`==================== ${title} ====================`)[1]?.split('\n====================')[0] ?? '';
  const off = await build();
  assert.equal(section(off, 'Disk errors (macOS log)').trim(), '(not running: not a Mac)');
  assert.equal(section(off, 'Disk health — signs (the two certain signs; roles only)').trim(), '(not running: not a Mac)');
  assert.ok(!off.includes('Disk errors (macOS log, last 2 hours)'));
  const m = world();
  readUntil(m.state, T0 - 7 * MIN);
  await m.w.tick();
  L.diskLog.instance = m.w;
  try {
    const on = await build(async () => 'the old search of this section, for comparison (last 2 hours): cut after 30 s: not known; the new one in the same 2 hours: 0 line(s)');
    assert.match(section(on, 'Disk errors (macOS log)').trimStart(), /^read whole until .*\n[\s\S]*the old search of this section, for comparison \(last 2 hours\): cut after 30 s: not known/);
    assert.match(section(on, 'Disk health — signs (the two certain signs; roles only)'), /shown on Home now: none\nwaiting to be judged: 0/);
  } finally {
    L.diskLog.instance = null;
  }
  db.close();
});

test('"device is not readable" is a note of its own kind, never "a kind not read before"; the report names the disk that wrote it, per disk for 24 hours and 7 days, with the last one', async () => {
  // Nov 27: the line "diskN: device is not readable." (most likely a hard disk spinning up, with many SCSI "not ready"
  // lines around it) was stored as storage-other, marked in State now as a kind not read before, and said in the report
  // as "(tied to no disk)" only.
  const c = L.classify('IOStorageFamily', 'disk6: device is not readable.');
  assert.equal(c.kind, 'not-readable');
  assert.equal(c.bsd, 'disk6');
  assert.deepEqual(c.detail, { dev: 'disk6' });
  const m = world();
  attach(m.db, { unit: 1, bsd: 'disk5', volume: 'VOL-MAIN', first: T0 - 5 * HOUR });
  m.roles.set('VOL-MAIN', { watchedAs: 'library', label: 'Main', name: 'Main' });
  readUntil(m.state, T0 - 7 * MIN);
  // A slice the disk's row does not list is tied through its whole disk.
  m.log.push({ at: T0 - 6 * MIN, sender: 'IOStorageFamily', words: 'disk5s3: device is not readable.' });
  m.log.push({ at: T0 - 5 * MIN, sender: 'IOStorageFamily', words: 'disk5: device is not readable.' });
  m.log.push({ at: T0 - 4 * MIN, sender: 'IOStorageFamily', words: 'disk9: device is not readable.' });
  m.log.push({ at: T0 - 4 * MIN + 1, sender: 'IOStorageFamily', words: 'disk9: device is not readable.' });
  // Three days ago, as the version before this one stored it (storage-other, the device only in the fold).
  const old = T0 - 3 * 24 * HOUR;
  m.db
    .prepare("INSERT INTO disk_events (at, last_at, kind, source, n, detail, fold) VALUES (?, ?, 'storage-other', 'log', 3, ?, ?)")
    .run(old, old, JSON.stringify({ w: 'device is not readable' }), `log|storage-other|disk9|device is not readable|${Math.floor(old / MIN)}`);
  // And one of yesterday, stored that old way too: it no longer raises the mark either.
  const yesterday = T0 - 2 * HOUR;
  m.db
    .prepare("INSERT INTO disk_events (at, last_at, kind, source, n, detail, fold) VALUES (?, ?, 'storage-other', 'log', 1, ?, ?)")
    .run(yesterday, yesterday, JSON.stringify({ w: 'device is not readable' }), `log|storage-other|disk9|device is not readable|${Math.floor(yesterday / MIN)}`);
  await m.w.tick();
  const tied = events(m.db).filter((e) => e.kind === 'not-readable');
  assert.equal(tied.length, 3);
  assert.equal(tied.filter((e) => e.unit_id === 1).length, 2);
  const line = L.diskLogLine(m.w.now(), T0, null, 'darwin');
  assert.ok(!line.broken.some((b) => /a kind not read before/.test(b)), line.broken.join('; '));
  const report = L.errorsSection(m.db, cursor(m.state), m.roles, T0, '');
  const row = report.split('\n').find((l) => l.startsWith('"device is not readable" by disk'))!;
  assert.ok(row, report);
  assert.match(row, /Main 2\/2 \(the last at 2026-11-23 11:55:00 UTC\)/);
  assert.match(row, /disk9, a device not among the library disks 3\/6 \(the last at 2026-11-23 11:56:00 UTC\)/);
  assert.match(report, /by kind, fixed readings \(24 hours \/ 7 days\): .*not-readable 4\/4/);
  assert.match(report, /storage-other by its words \(7 days\): none/);
});
