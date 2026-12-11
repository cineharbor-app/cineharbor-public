import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DISK_WATCH_DDL,
  MacLane,
  NEAR_MS,
  VIEWING_CEILING_MS,
  attachAt,
  attachAtLocation,
  attachById,
  attachChangedSince,
  attachNamed,
  attachWithProduct,
  attachWithVolume,
  diskFactsReader,
  diskRoles,
  heldByViewing,
  key16,
  macArgv,
  macOptions,
  maskSaid,
  newestAttach,
  newestTiedAttach,
  noteRun,
  openAttach,
  outcomeOf,
  rolesNow,
  watchingNow,
} from '../src/system/diskwatchseam.ts';

const memory = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(DISK_WATCH_DDL);
  return db;
};
const say = (s: string) => ['-e', `process.stdout.write(${JSON.stringify(s)})`];
const mapStore = () => {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};

// ---------- the tables ----------

test('the tables are made in an empty database (and making them again changes nothing), and a line repeated within a minute is one row that counts two', () => {
  const db = memory();
  db.exec(DISK_WATCH_DDL);
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  assert.deepEqual(names, ['disk_attach', 'disk_events', 'disk_io_hours', 'disk_log_polls', 'disk_log_shapes', 'disk_reader_hours', 'disk_told', 'disk_units']);
  const add = db.prepare(
    `INSERT INTO disk_events (at, last_at, kind, source, n, fold) VALUES (?, ?, 'media', 'log', 1, ?)
     ON CONFLICT(fold) DO UPDATE SET n = n + excluded.n, last_at = max(last_at, excluded.last_at)`,
  );
  add.run(1_000, 1_000, 'log|media|7||0');
  add.run(31_000, 31_000, 'log|media|7||0');
  assert.deepEqual({ ...(db.prepare('SELECT at, last_at, n, counted FROM disk_events').get() as object) }, { at: 1_000, last_at: 31_000, n: 2, counted: null });
});

// ---------- starting a program of the Mac ----------

test("a program's time limit is a whole number of milliseconds, its kill cannot be ignored, and there is no shell (Node refuses a fraction)", () => {
  const o = macOptions({ limitMs: 20_000.4 });
  assert.equal(o.timeout, 20_000);
  assert.ok(Number.isInteger(o.timeout) && Number.isInteger(o.maxBuffer));
  assert.equal(macOptions({ limitMs: 0.2 }).timeout, 1);
  assert.equal(o.killSignal, 'SIGKILL');
  assert.equal(o.shell, false);
  assert.equal(o.env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin');
});

test('a background read is started under taskpolicy -b, with every argument as it was given', () => {
  assert.deepEqual(macArgv('ioreg', ['-r', '-c', 'IOBlockStorageDriver'], true), ['taskpolicy', ['-b', 'ioreg', '-r', '-c', 'IOBlockStorageDriver']]);
  assert.deepEqual(macArgv('ioreg', ['-a'], false), ['ioreg', ['-a']]);
});

test('the real runner: a program that answers, one that ends with an exit code, one that is not on this machine', async () => {
  const lane = new MacLane('t1');
  const a = await lane.run(process.execPath, say('twelve numbers\n'), { limitMs: 10_000 });
  assert.deepEqual({ ok: a.ok, out: a.ok && a.stdout }, { ok: true, out: 'twelve numbers\n' });
  const b = await lane.run(process.execPath, ['-e', 'process.stderr.write("log: bad predicate \\"a private name\\"\\nmore"); process.exit(64)'], { limitMs: 10_000 });
  assert.deepEqual({ ok: b.ok, why: !b.ok && b.why, code: !b.ok && b.code, said: !b.ok && b.said }, { ok: false, why: 'failed', code: 64, said: 'log: bad predicate …' });
  const c = await lane.run('/nonexistent/ioreg', ['-a'], { limitMs: 10_000 });
  assert.deepEqual({ ok: c.ok, why: !c.ok && c.why }, { ok: false, why: 'missing' });
  assert.equal(outcomeOf(a), 'whole');
  assert.equal(outcomeOf(b), 'failed');
  assert.equal(outcomeOf(c), 'missing');
  assert.equal(lane.busy(), false);
});

test('on a machine with no taskpolicy a background read says "missing", never an empty answer (the real runner)', { skip: process.platform === 'darwin' }, async () => {
  const a = await new MacLane('t2').run('ioreg', ['-r', '-c', 'IOBlockStorageDriver', '-l', '-w', '0', '-a'], { limitMs: 5_000, background: true });
  assert.deepEqual({ ok: a.ok, why: !a.ok && a.why }, { ok: false, why: 'missing' });
});

test('a program that hangs is killed at its limit, also a limit with a fraction, and the answer comes only once it is gone', async () => {
  const lane = new MacLane('t3');
  const t0 = Date.now();
  const p = lane.run(process.execPath, ['-e', 'process.stdout.write("half an answer"); setTimeout(() => {}, 60000)'], { limitMs: 400.5 });
  assert.equal(lane.busy(), true);
  // One at a time: a second run of the same lane is refused while the first is out.
  const second = await lane.run(process.execPath, say('x'), { limitMs: 1_000 });
  assert.deepEqual({ ok: second.ok, why: !second.ok && second.why }, { ok: false, why: 'busy' });
  const a = await p;
  assert.deepEqual({ ok: a.ok, why: !a.ok && a.why }, { ok: false, why: 'cut' });
  assert.ok(Date.now() - t0 < 5_000, 'cut at its limit');
  assert.equal(lane.busy(), false, 'the kill was waited for');
  assert.equal(outcomeOf(a), 'cut');
});

test('an answer past its size limit is "too big", never read as whatever came before the cut', async () => {
  const a = await new MacLane('t4').run(process.execPath, ['-e', 'process.stdout.write("x".repeat(200000))'], { limitMs: 10_000, maxBytes: 1_000 });
  assert.deepEqual({ ok: a.ok, why: !a.ok && a.why }, { ok: false, why: 'too-big' });
});

test('stopping the lane kills the program that runs (Core is ending)', async () => {
  const lane = new MacLane('t5');
  const p = lane.run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { limitMs: 30_000 });
  await new Promise((r) => setTimeout(r, 200));
  lane.stop();
  const a = await p;
  assert.equal(a.ok, false);
  assert.equal(lane.busy(), false);
});

test('the program that runs is written down and the note is gone once it ended', async () => {
  const store = mapStore();
  const lane = new MacLane('counters', store);
  const p = lane.run(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { limitMs: 10_000 });
  const rec = store.m.get('health.child.counters') as { pid: number; cmd: string };
  assert.ok(rec.pid > 1);
  assert.ok(rec.cmd.startsWith(process.execPath));
  await p;
  assert.equal(store.m.get('health.child.counters'), null);
});

test('a program the Core before left running is killed at the start; a process with its number and another command line is not', async () => {
  const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'left-behind-reader'], { stdio: 'ignore' });
  const gone = new Promise<string | null>((r) => left.on('exit', (_c, sig) => r(sig)));
  await new Promise((r) => setTimeout(r, 300));
  const store = mapStore();
  // Another program's number under our name: neither believed nor killed.
  store.set('health.child.log', { pid: left.pid, at: 1, cmd: 'log show --start 2026-01-01 00:00:00 --style compact' });
  assert.equal(await new MacLane('log', store).reap(), 'not-ours');
  assert.equal(left.exitCode, null);
  assert.equal(store.m.get('health.child.log'), null);
  // Its own command line: killed.
  store.set('health.child.log', { pid: left.pid, at: 1, cmd: `${process.execPath} -e setTimeout(() => {}, 60000) left-behind-reader` });
  assert.equal(await new MacLane('log', store).reap(), 'killed');
  assert.equal(await gone, 'SIGKILL');
  // A number nobody has, and no note at all.
  store.set('health.child.log', { pid: left.pid, at: 1, cmd: `${process.execPath} -e setTimeout(() => {}, 60000) left-behind-reader` });
  assert.equal(await new MacLane('log', store).reap(), 'gone');
  assert.equal(await new MacLane('log', store).reap(), 'none');
});

test("a tool's own words are kept without what stands between quotes", () => {
  assert.equal(maskSaid('\n  log: error: no such "Volume Name" here\nsecond'), 'log: error: no such … here');
  assert.equal(maskSaid('x'.repeat(500)).length, 200);
});

// ---------- somebody is watching ----------

test('somebody is watching when viewing mode says so, or, with viewing mode switched off, when its last look saw something playing', () => {
  const now = 10_000_000;
  const get = (v: unknown) => <T>(_k: string) => v as T | null;
  assert.deepEqual(watchingNow(get(null), now), { watching: false, since: null });
  assert.deepEqual(watchingNow(get({ on: true, since: now - 5_000 }), now), { watching: true, since: now - 5_000 });
  assert.deepEqual(watchingNow(get({ on: false, read: { at: now - 30_000, seen: 'playing' } }), now), { watching: true, since: null });
  assert.deepEqual(watchingNow(get({ on: false, read: { at: now - 30_000, seen: 'paused' } }), now), { watching: false, since: null });
  assert.deepEqual(watchingNow(get({ on: false, read: { at: now - 10 * 60_000, seen: 'playing' } }), now), { watching: false, since: null }, 'an old look tells nothing');
  assert.deepEqual(watchingNow(get({ on: false, read: { at: now - 30_000, seen: 'unknown' } }), now), { watching: false, since: null });
});

test('a reader does not run during a viewing; after six hours of one viewing it runs once in half an hour', () => {
  const now = 100 * 3_600_000;
  const on = (ago: number) => ({ watching: true, since: now - ago });
  assert.equal(heldByViewing({ watching: false, since: null }, null, null, now), false);
  assert.equal(heldByViewing(on(60_000), null, now - 10 * 60_000, now), true);
  assert.equal(heldByViewing(on(VIEWING_CEILING_MS + 1), null, now - 31 * 60_000, now), false);
  assert.equal(heldByViewing(on(VIEWING_CEILING_MS + 1), null, now - 5 * 60_000, now), true);
  // Viewing mode switched off: the record has no start, the reader's own first skipped turn counts.
  assert.equal(heldByViewing({ watching: true, since: null }, now - 60_000, null, now), true);
  assert.equal(heldByViewing({ watching: true, since: null }, now - VIEWING_CEILING_MS - 1, null, now), false);
  assert.equal(heldByViewing({ watching: true, since: null }, null, null, now), true);
});

// ---------- which disk it was ----------

function disks() {
  const db = memory();
  const unit = db.prepare("INSERT INTO disk_units (serial_key, location, size, product_keys, bus, hub, tied_by, first_at, last_at) VALUES (?, ?, ?, ?, 'usb', ?, 'serial', 0, 0)");
  unit.run('aaaa', 17, 24e12, ` ${key16('Alder Disk 1000')} `, 16);
  unit.run('bbbb', 18, 24e12, ` ${key16('Alder Disk 1000')} `, 16);
  unit.run('cccc', 33, 4e12, ` ${key16('Birch Fast 4')} `, null);
  const row = db.prepare('INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, location, volume_id, name_key, seen_after, first_at, last_at, ended_at, ended_how) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const T = 1_000_000_000;
  // Unit 1 was disk8 until it left between the samples at T+600 s and T+660 s, and came back as disk9.
  row.run(1, 501, 'disk8', ' disk8 disk8s1 disk8s2 ', 17, 'AAAA-1', key16('Main'), null, T, T + 600_000, T + 660_000, 'gone');
  row.run(1, 502, 'disk9', ' disk9 disk9s1 disk9s2 ', 17, 'AAAA-1', key16('Main'), T + 600_000, T + 660_000, T + 900_000, null, null);
  row.run(2, 503, 'disk5', ' disk5 disk5s1 disk5s2 ', 18, 'BBBB-2', key16('Second'), null, T, T + 900_000, null, null);
  row.run(3, 504, 'disk6', ' disk6 disk6s1 disk6s2 disk7 disk7s1 ', 33, 'CCCC-3', key16('Fast'), null, T, T + 900_000, null, null);
  return { db, T };
}

test('a device name is the disk that had it at that moment: before it left, after it came back under another number, never one whose number only begins the same', () => {
  const { db, T } = disks();
  assert.equal(attachAt(db, 'disk8s1', T + 300_000)?.id, 1);
  assert.equal(attachAt(db, 'disk8s1', T + 630_000)?.id, 1, 'between its last sample and the one that missed it');
  assert.equal(attachAt(db, 'disk8s1', T + 700_000), null, 'the number is nobody\'s after that');
  assert.equal(attachAt(db, 'disk9s2', T + 630_000)?.id, 2, 'it may have come back any time after the sample before');
  assert.equal(attachAt(db, 'disk7s1', T + 10)?.unit_id, 3, 'a volume in the container the Mac makes for an APFS disk');
  assert.equal(attachAt(db, 'disk7', T + 10)?.unit_id, 3);
  assert.equal(attachAt(db, 'disk70', T + 10), null);
  assert.equal(attachAt(db, 'disk5s', T + 10), null);
  assert.equal(attachAt(db, 'disk8s1', T - NEAR_MS - 1), null, 'long before its first sample');
  assert.equal(attachAt(db, 'disk8s1', T - NEAR_MS + 1)?.id, 1);
});

test('a volume name, a USB place and a product name each find their disk; a product two disks share finds none', () => {
  const { db, T } = disks();
  assert.equal(attachNamed(db, key16('Second'), T + 10)?.unit_id, 2);
  assert.equal(attachNamed(db, key16('Main'), T + 630_000)?.id, 2, 'the same drive twice in the stretch nobody sampled: its newer row');
  assert.equal(attachNamed(db, key16('Nobody'), T + 10), null);
  assert.equal(attachAtLocation(db, 33, T + 10)?.unit_id, 3);
  assert.equal(attachAtLocation(db, 99, T + 10), null);
  assert.equal(attachWithProduct(db, key16('Birch Fast 4'), T + 10)?.unit_id, 3);
  assert.equal(attachWithProduct(db, key16('Alder Disk 1000'), T + 10), null);
  assert.equal(attachWithProduct(db, 'not a key', T + 10), null);
});

test("the log watch reads the counters' rows only through these: by id, a drive's newest row (tied or not), the open rows, the rows that began or ended since, a volume's disk at a moment", () => {
  const { db, T } = disks();
  db.prepare("UPDATE disk_attach SET fs_type = 'apfs' WHERE id = 4").run();
  db.prepare("INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, location, seen_after, first_at, last_at) VALUES (1, 505, 'disk10', ' disk10 ', 17, ?, ?, ?)").run(T + 900_000, T + 960_000, T + 960_000);
  assert.equal(attachById(db, 4)?.fs_type, 'apfs');
  assert.equal(attachById(db, 99), null);
  assert.equal(newestAttach(db, 1)?.id, 5, 'the newest row, even before the Mac named its volume');
  assert.equal(newestTiedAttach(db, 1)?.id, 2, 'the newest row the Mac tied to a volume');
  assert.equal(newestAttach(db, 42), null);
  assert.deepEqual(openAttach(db).map((r) => r.id), [3, 4, 2, 5], 'oldest first');
  assert.deepEqual(attachChangedSince(db, T + 600_000).map((r) => r.id), [1, 2, 5], 'the row that ended, the one that came back, the new one');
  assert.equal(attachWithVolume(db, 'aaaa-1', T + 300_000)?.id, 1, 'any letter case');
  assert.equal(attachWithVolume(db, 'AAAA-1', T + 800_000)?.id, 2);
  assert.equal(attachWithVolume(db, 'ZZZZ-9', T + 10), null);
  assert.equal(diskFactsReader.ask, null, 'nobody set the facts reader: the log watch hears "could not find out"');
});

test('a certain sign is kept once per volume and sign; a poll keeps its late lines, its lines outside the stretch and its lines by sender', () => {
  const db = memory();
  const told = db.prepare("INSERT INTO disk_told (volume_id, class, first_at, last_at, n, shown_from, telegram) VALUES (?, ?, 1, 1, 1, 1, 'owed')");
  told.run('AAAA-1', 'surface');
  told.run('AAAA-1', 'structure');
  assert.throws(() => told.run('AAAA-1', 'surface'), /UNIQUE|PRIMARY/);
  assert.deepEqual({ ...(db.prepare("SELECT unit_id, other_volume FROM disk_told WHERE class = 'surface'").get() as object) }, { unit_id: null, other_volume: null }, 'the drive need not be known to tell');
  db.prepare("INSERT INTO disk_log_polls (started_at, from_at, to_at, outcome, ms, lines, fresh, late, outside, senders) VALUES (1, 0, 1, 'whole', 5, 4, 3, 1, 0, '{\"HFS\":3}')").run();
  assert.deepEqual({ ...(db.prepare('SELECT late, outside, senders FROM disk_log_polls').get() as object) }, { late: 1, outside: 0, senders: '{"HFS":3}' });
});

test('a name is stored as a key that does not hold it, the same however its letters were composed', () => {
  assert.match(key16('Main'), /^[0-9a-f]{16}$/);
  assert.equal(key16('Café'), key16('Café'));
  assert.notEqual(key16('Main'), key16('main'));
});

// ---------- what the readers cost ----------

test("a reader's runs are summed by the hour, and a turn skipped for a viewing is counted without being a run", () => {
  const db = memory();
  const hour = 500_000;
  const at = hour * 3_600_000 + 5;
  noteRun(db, 'log', 'whole', 1_200.4, at);
  noteRun(db, 'log', 'cut', 20_000, at + 60_000);
  noteRun(db, 'log', 'held', 0, at + 120_000);
  noteRun(db, 'counters', 'missing', 3, at);
  noteRun(db, 'log', 'whole', 900, at + 3_600_000);
  const rows = db.prepare('SELECT * FROM disk_reader_hours ORDER BY reader, hour').all() as Record<string, unknown>[];
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { reader: 'counters', hour, runs: 1, whole: 0, cut: 0, failed: 0, missing: 1, held: 0, ms_sum: 3, ms_max: 3 },
      { reader: 'log', hour, runs: 2, whole: 1, cut: 1, failed: 0, missing: 0, held: 1, ms_sum: 21_200, ms_max: 20_000 },
      { reader: 'log', hour: hour + 1, runs: 1, whole: 1, cut: 0, failed: 0, missing: 0, held: 0, ms_sum: 900, ms_max: 900 },
    ],
  );
});

// ---------- roles ----------

test("each disk's role comes from the volume ids on file: the library's disks, a copy's two ends, a disk waiting for its erase; any other disk has none", () => {
  const roles = diskRoles({
    remembered: [
      { root: '/Volumes/Main/Media', uuid: 'aaaa-1', extra: false },
      { root: '/Volumes/Second/Media', uuid: 'BBBB-2', extra: true },
      { root: '/Volumes/Fast/Media', uuid: 'CCCC-3', extra: true },
    ],
    extraRoots: ['/Volumes/Second/Media', '/Volumes/Fast/Media'],
    migrate: { phase: 'copying', source: '/Volumes/Main', target: '/Volumes/Third', sourceUuid: 'AAAA-1', targetUuid: 'DDDD-4' },
    erasePending: [{ uuid: 'EEEE-5', name: null }],
  });
  assert.deepEqual(roles.get('AAAA-1'), { watchedAs: 'library', label: 'Main', name: 'Main' }, 'the library disk a copy reads from is first of all the library disk');
  assert.deepEqual(roles.get('BBBB-2'), { watchedAs: 'library', label: 'disk 2', name: 'Second' });
  assert.equal(roles.get('CCCC-3')?.label, 'disk 3');
  assert.deepEqual(roles.get('DDDD-4'), { watchedAs: 'copy-target', label: 'copy target', name: 'Third' });
  assert.deepEqual(roles.get('EEEE-5'), { watchedAs: 'awaiting-erase', label: 'waiting for erase', name: null });
  assert.equal(roles.get('FFFF-6'), undefined);
  // After the switch the old disk is no library disk any more: it is the old library disk until it is erased.
  const after = diskRoles({ remembered: [{ root: '/Volumes/Third/Media', uuid: 'DDDD-4', extra: false }], extraRoots: [], migrate: { phase: 'done', source: '/Volumes/Main old', target: '/Volumes/Third', sourceUuid: 'AAAA-1', targetUuid: 'DDDD-4' }, erasePending: [] });
  assert.equal(after.get('DDDD-4')?.label, 'Main');
  assert.deepEqual(after.get('AAAA-1'), { watchedAs: 'copy-source', label: 'old library disk', name: 'Main old' });
  // From Core's own records: the manager's ids, the order in Settings, the stored move and the erase notes.
  const now = rolesNow({
    stack: { rememberedDisks: () => [{ root: '/Volumes/Main/Media', uuid: 'AAAA-1', extra: false }, { root: '/Volumes/Second/Media', uuid: 'BBBB-2', extra: true }] },
    settings: { get: () => ({ libraryDisks: [{ root: '/Volumes/Second/Media' }] }) },
    state: { get: <T>(k: string) => (k === 'disks.erasePending' ? [{ uuid: 'EEEE-5', name: 'Cedar' }] : null) as T | null },
  });
  assert.deepEqual([...now].map(([k, r]) => `${k} ${r.label} ${r.name}`), ['AAAA-1 Main Main', 'BBBB-2 disk 2 Second', 'EEEE-5 waiting for erase Cedar']);
  // A copy paused or stopped on an error keeps both ends watched: the target holds a part copy.
  for (const phase of ['paused', 'error']) assert.equal(diskRoles({ remembered: [], extraRoots: [], migrate: { phase, target: '/Volumes/Third', targetUuid: 'DDDD-4', sourceUuid: 'AAAA-1' }, erasePending: [] }).get('DDDD-4')?.label, 'copy target');
  // No copy: its record's ids name nothing.
  assert.equal(diskRoles({ remembered: [], extraRoots: [], migrate: { phase: 'idle', sourceUuid: 'AAAA-1' }, erasePending: [] }).size, 0);
});
