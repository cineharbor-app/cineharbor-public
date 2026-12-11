import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'diskcounters-'));
const { openDb } = await import('../src/db.ts');
const { StateStore } = await import('../src/discovery/candidates.ts');
const seam = await import('../src/system/diskwatchseam.ts');
const dc = await import('../src/system/diskcounters.ts');
const { DiskCounters, parseCounters, parseUsb, parseBoot, countersLine, startDiskCounters, COUNTERS_CMD, USB_CMD, BOOT_CMD, WAKE_CMD, IOSTAT_NOW, STAT_NAMES } = dc;
type MacAnswer = import('../src/system/diskwatchseam.ts').MacAnswer;
type DiskRole = import('../src/system/diskwatchseam.ts').DiskRole;

// ---------------------------------------------------------------------------------------------------
// Fixtures: the shape Apple's published source fixes (HEALTH-STEP1 4.1), with made-up numbers and names only.

type Stats = Partial<Record<(typeof STAT_NAMES)[number], number>>;
const full = (o: { rops?: number; rbytes?: number; rtime?: number; wops?: number; wbytes?: number; wtime?: number; rerr?: number; werr?: number } = {}): Stats => ({
  'Bytes (Read)': o.rbytes ?? 0,
  'Bytes (Write)': o.wbytes ?? 0,
  'Errors (Read)': o.rerr ?? 0,
  'Errors (Write)': o.werr ?? 0,
  'Latency Time (Read)': 0,
  'Latency Time (Write)': 0,
  'Operations (Read)': o.rops ?? 0,
  'Operations (Write)': o.wops ?? 0,
  'Retries (Read)': 0,
  'Retries (Write)': 0,
  'Total Time (Read)': o.rtime ?? 0,
  'Total Time (Write)': o.wtime ?? 0,
});
const kv = (s: Stats) => Object.entries(s).map(([k, v]) => `<key>${k}</key><integer>${v}</integer>`).join('');
/** One IOBlockStorageDriver with its whole disk and partitions (an APFS disk: a container disk under its second partition). */
function driver(id: number, bsd: string, stats: Stats, o: { parts?: number; apfs?: string; size?: number; extra?: string } = {}): string {
  const parts = Array.from({ length: o.parts ?? 2 }, (_, i) => {
    const name = `${bsd}s${i + 1}`;
    const container = o.apfs && i === 1 ? `<key>IORegistryEntryChildren</key><array><dict><key>IORegistryEntryChildren</key><array><dict><key>BSD Name</key><string>${o.apfs}</string><key>Whole</key><true/><key>IORegistryEntryChildren</key><array><dict><key>BSD Name</key><string>${o.apfs}s1</string><key>Whole</key><false/></dict></array></dict></array></dict></array>` : '';
    return `<dict><key>BSD Name</key><string>${name}</string><key>Whole</key><false/>${container}</dict>`;
  }).join('');
  return `<dict><key>IOObjectClass</key><string>IOBlockStorageDriver</string><key>IORegistryEntryID</key><integer>${id}</integer>${o.extra ?? ''}<key>Statistics</key><dict>${kv(stats)}</dict>
  <key>IORegistryEntryChildren</key><array><dict><key>IOObjectClass</key><string>IOMedia</string><key>BSD Name</key><string>${bsd}</string><key>Whole</key><true/><key>Size</key><integer>${o.size ?? 24000277250048}</integer>
  <key>IORegistryEntryChildren</key><array><dict><key>IORegistryEntryChildren</key><array>${parts}</array></dict></array></dict></array></dict>`;
}
const plistOf = (items: string[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><array>${items.join('')}</array></plist>\n`;

type Usb = { loc: number; serial?: string; product?: string; drivers?: number[]; below?: Usb[]; smart?: boolean };
function usbDev(u: Usb): string {
  const drv = (u.drivers ?? []).map((id) => `<dict><key>IOObjectClass</key><string>IOSCSIPeripheralDeviceNub</string><key>Device Characteristics</key><dict><key>Product Name</key><string>${u.product ?? 'Alder Disk 1000'}</string></dict>${u.smart ? '<key>SMART Capable</key><true/>' : ''}<key>IORegistryEntryChildren</key><array><dict><key>IORegistryEntryID</key><integer>${id}</integer><key>Statistics</key><dict/></dict></array></dict>`).join('');
  const below = (u.below ?? []).map(usbDev).join('');
  return `<dict><key>IOObjectClass</key><string>IOUSBHostDevice</string><key>locationID</key><integer>${u.loc}</integer>${u.serial ? `<key>USB Serial Number</key><string>${u.serial}</string>` : ''}<key>USB Product Name</key><string>${u.product ?? 'Alder Disk 1000'}</string><key>IORegistryEntryChildren</key><array>${drv}${below}</array></dict>`;
}
const usbPlist = (devs: Usb[]) => plistOf(devs.map(usbDev));

const ok = (stdout: string): MacAnswer => ({ ok: true, stdout, ms: 30 });
const BOOT = '{ sec = 1763884872, usec = 512345 } Sun Nov 23 08:01:12 2026\n';
const T0 = Date.UTC(2026, 10, 23, 9, 0, 30);

/** A rig: a real database, the state store on it, a clock, and lanes that hand out recorded answers. */
function rig(o: { roles?: Map<string, DiskRole>; facts?: () => Promise<unknown>; db?: ReturnType<typeof openDb> } = {}) {
  const db = o.db ?? openDb(':memory:');
  const state = new StateStore(db);
  const clock = { t: T0 };
  const answers = { counters: [] as (MacAnswer | (() => Promise<MacAnswer>))[], usb: [] as MacAnswer[], boot: ok(BOOT) as MacAnswer, wake: { ok: false, why: 'failed', ms: 3, code: 1 } as MacAnswer };
  const calls: string[] = [];
  let factsAsked = 0;
  const lane = (name: 'counters' | 'ask') => ({
    run: async (cmd: string, args: string[]) => {
      calls.push(`${name}: ${cmd} ${args.join(' ')}`);
      if (name === 'counters') {
        const a = answers.counters.shift();
        if (!a) return { ok: false, why: 'failed', ms: 1, code: 1 } as MacAnswer;
        return typeof a === 'function' ? a() : a;
      }
      if (cmd === 'ioreg') return answers.usb.length > 1 ? answers.usb.shift()! : (answers.usb[0] ?? ({ ok: false, why: 'failed', ms: 1, code: 1 } as MacAnswer));
      return args.includes('kern.boottime') ? answers.boot : answers.wake;
    },
    reap: async () => 'none',
    stop: () => {},
    stuckSince: () => null as number | null,
  });
  const lanes = { counters: lane('counters'), ask: lane('ask') };
  const make = () =>
    new DiskCounters({
      db,
      state,
      roles: () => o.roles ?? new Map(),
      facts: async () => {
        factsAsked++;
        return (o.facts ? await o.facts() : null) as never;
      },
      log: () => {},
      now: () => clock.t,
      lanes,
    });
  const c = make();
  const step = async (counters: string | MacAnswer, usb?: string | MacAnswer, dt = 60_000) => {
    clock.t += dt;
    answers.counters.push(typeof counters === 'string' ? ok(counters) : counters);
    if (usb !== undefined) answers.usb = [typeof usb === 'string' ? ok(usb) : usb];
    await c.tick();
  };
  const rows = () => db.prepare('SELECT * FROM disk_attach ORDER BY id').all() as Record<string, unknown>[];
  const units = () => db.prepare('SELECT * FROM disk_units ORDER BY unit_id').all() as Record<string, unknown>[];
  const hours = () => db.prepare('SELECT * FROM disk_io_hours ORDER BY hour, unit_id').all() as Record<string, number | null>[];
  return { db, state, clock, answers, calls, c, make, step, rows, units, hours, factsAsked: () => factsAsked };
}
const roleMap = (entries: [string, string, DiskRole['watchedAs']?][]) => new Map(entries.map(([id, label, w]) => [id, { watchedAs: w ?? 'library', label, name: null } as DiskRole]));

// ---------------------------------------------------------------------------------------------------

test("the counters' command is taskpolicy -b ioreg … -a with a 5,000 ms limit, the USB question's and the two sysctl runs' likewise: whole milliseconds, SIGKILL, no shell (the real argument and options builders)", () => {
  assert.deepEqual(seam.macArgv(COUNTERS_CMD.cmd, COUNTERS_CMD.args, true), ['taskpolicy', ['-b', 'ioreg', '-r', '-c', 'IOBlockStorageDriver', '-l', '-w', '0', '-a']]);
  assert.deepEqual(seam.macArgv(USB_CMD.cmd, USB_CMD.args, true), ['taskpolicy', ['-b', 'ioreg', '-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0', '-a']]);
  assert.deepEqual(seam.macArgv(BOOT_CMD.cmd, BOOT_CMD.args, true), ['taskpolicy', ['-b', 'sysctl', '-n', 'kern.boottime']]);
  assert.deepEqual(seam.macArgv(WAKE_CMD.cmd, WAKE_CMD.args, true), ['taskpolicy', ['-b', 'sysctl', '-n', 'kern.waketime']]);
  for (const [c, ms] of [[COUNTERS_CMD, 5_000], [USB_CMD, 10_000], [BOOT_CMD, 5_000], [WAKE_CMD, 5_000]] as const) {
    const opt = seam.macOptions({ limitMs: c.limitMs, background: true });
    assert.equal(opt.timeout, ms);
    assert.ok(Number.isInteger(opt.timeout));
    assert.equal(opt.killSignal, 'SIGKILL');
    assert.equal(opt.shell, false);
  }
});

test('"Disk speed now" asks iostat for every disk, with a kill nothing ignores (the real options, handed to the real execFile)', async () => {
  assert.deepEqual(IOSTAT_NOW.args, ['-d', '-n', '16', '-c', '4', '-w', '2']);
  assert.deepEqual(IOSTAT_NOW.options, { timeout: 15_000, killSignal: 'SIGKILL' });
  // Node checks the options before it starts anything: a bad limit or signal would throw here, not say ENOENT.
  const code = await new Promise((resolve) => execFile('cineharbor-no-such-iostat', IOSTAT_NOW.args, IOSTAT_NOW.options, (err) => resolve((err as { code?: unknown } | null)?.code)));
  assert.equal(code, 'ENOENT');
  const src = fs.readFileSync(new URL('../src/system/diagnostics.ts', import.meta.url), 'utf8');
  assert.match(src, /run\('iostat', IOSTAT_NOW\.args, IOSTAT_NOW\.options\)/);
});

test('on a machine with no ioreg there is no sample, State now says "not known since", and no disk\'s row is ended (the real runner)', { skip: process.platform === 'darwin' }, async () => {
  const db = openDb(':memory:');
  const state = new StateStore(db);
  db.prepare("INSERT INTO disk_units (unit_id, bus, tied_by, first_at, last_at) VALUES (1, 'usb', 'new', 1, 1)").run();
  db.prepare("INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, first_at, last_at) VALUES (1, 9, 'disk8', ' disk8 ', 1, 1)").run();
  state.set('health.counters', { ...dc.emptyRecord(), at: 1, disks: { 9: { attach: 1, unit: 1, totals: Array(12).fill(0), stillRun: 0, ms: [], hour: 0, at: 1 } } });
  const c = new DiskCounters({ db, state, roles: () => new Map(), facts: async () => null, log: () => {} });
  await c.tick();
  const line = countersLine(c.now());
  assert.match(line.state, /^not known since \d\d:\d\d UTC \(the registry tool is not on this machine\)$/);
  assert.equal((db.prepare('SELECT ended_at FROM disk_attach').get() as { ended_at: number | null }).ended_at, null);
  assert.equal((db.prepare("SELECT missing FROM disk_reader_hours WHERE reader = 'counters'").get() as { missing: number }).missing, 1);
  c.stop();
  db.close();
});

test("the registry's answer for a Mac with six disks gives each its twelve numbers and the device names under it, an APFS disk's container too", () => {
  const xml = plistOf([
    driver(4294969801, 'disk8', full({ rops: 1402113, rbytes: 918734592000, rtime: 8123456789012, wops: 212, wbytes: 1048576, wtime: 40123456 })),
    driver(4294969802, 'disk4', full({ rops: 5 }), { apfs: 'disk5' }),
    driver(4294969803, 'disk6', full()),
    driver(4294969804, 'disk7', full()),
    driver(4294969805, 'disk0', full(), { size: 500277790720 }),
    driver(4294969806, 'disk9', full()),
  ]);
  const p = parseCounters(xml);
  assert.ok(p.ok);
  assert.equal(p.disks.length, 6);
  assert.deepEqual(p.disks[0], { id: 4294969801, totals: [918734592000, 1048576, 0, 0, 0, 0, 1402113, 212, 0, 0, 8123456789012, 40123456], bsd: 'disk8', under: ['disk8', 'disk8s1', 'disk8s2'], size: 24000277250048 });
  assert.deepEqual(p.disks[1].under, ['disk4', 'disk4s1', 'disk4s2', 'disk5', 'disk5s1']);
  assert.equal(p.disks[1].bsd, 'disk4');
  assert.equal(p.disks[4].size, 500277790720);
});

test('a counter the registry does not print is "not known", never zero, and its hourly sum stays out', async () => {
  const s1 = full({ rops: 100, rbytes: 1000 });
  delete s1['Errors (Read)'];
  delete s1['Bytes (Read)'];
  const p = parseCounters(plistOf([driver(7, 'disk8', s1)]));
  assert.ok(p.ok);
  assert.equal(p.disks[0].totals[0], null);
  assert.equal(p.disks[0].totals[2], null);
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', s1)]), usbPlist([]));
  const s2 = { ...s1, 'Operations (Read)': 400 };
  await r.step(plistOf([driver(7, 'disk8', s2)]));
  const h = r.hours().at(-1)!;
  assert.equal(h.read_ops, 300);
  assert.equal(h.read_bytes, 0);
  assert.equal(h.read_errors, 0);
});

test('an empty answer, a cut answer and an answer that is not a list make no sample and end no row; the last shape is kept for the report without a single value', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 1 }))]), usbPlist([]));
  assert.equal(r.rows().length, 1);
  const at = r.state.get<{ at: number }>('health.counters')!.at;
  await r.step('');
  await r.step({ ok: false, why: 'cut', ms: 5000 });
  await r.step('<plist version="1.0"><dict><key>IORegistryEntryID</key><integer>918734592000</integer><key>Name</key><string>Alder Disk 1000</string></dict></plist>');
  assert.equal(r.rows()[0].ended_at, null);
  assert.equal(r.state.get<{ at: number }>('health.counters')!.at, at);
  const report = r.c.countersSection();
  assert.match(report, /answers not in the expected form:\n {2}counters \(.*\):\n {4}top: dict \(expected an array\)/);
  assert.doesNotMatch(report, /918734592000|Alder/);
  assert.match(countersLine(r.c.now()).state, /^not known since/);
  const p = parseCounters(plistOf(['<dict><key>IOObjectClass</key><string>IOBlockStorageDriver</string><key>IORegistryEntryID</key><integer>5</integer></dict>']));
  assert.ok(!p.ok);
  assert.deepEqual(p.shape, ['top: array of 1; no object has both an IORegistryEntryID and Statistics', 'object 1: IOObjectClass: string, IORegistryEntryID: number']);
});

test('a driver object that is gone ends its row at that sample; one that is new begins one after the USB question', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([{ loc: 0x01100000, serial: 'SER-A', drivers: [7] }]));
  assert.equal(r.rows().length, 1);
  assert.equal(r.units()[0].bus, 'usb');
  assert.equal(r.units()[0].location, 0x01100000);
  const t = r.clock.t;
  await r.step(plistOf([driver(8, 'disk9', full())]), usbPlist([{ loc: 0x02100000, serial: 'SER-B', drivers: [8] }]));
  const rows = r.rows();
  assert.equal(rows[0].ended_at, t + 60_000);
  assert.equal(rows[0].ended_how, 'gone');
  assert.equal(rows[1].bsd, 'disk9');
  assert.equal(rows[1].seen_after, t);
  assert.ok(r.calls.some((c) => c.startsWith('ask: ioreg -r -c IOUSBHostDevice')));
});

test('a restart of Core between two samples is not a re-attach, and a sample is saved with its record whole or not at all (the real database)', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 10 }))]), usbPlist([]));
  // A new Core on the same database: the record is read back, the open row continues.
  const r2 = rig({ db: r.db });
  r2.clock.t = r.clock.t;
  await r2.step(plistOf([driver(7, 'disk8', full({ rops: 30 }))]));
  assert.equal(r2.rows().length, 1);
  assert.equal(r2.rows()[0].ended_at, null);
  // A throw in the middle of the writes (here: the hourly row refused) leaves neither the rows nor the record.
  r.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON disk_io_hours BEGIN SELECT RAISE(ABORT, 'refused'); END; CREATE TRIGGER refuse2 BEFORE UPDATE ON disk_io_hours BEGIN SELECT RAISE(ABORT, 'refused'); END;");
  const before = JSON.stringify(r2.state.get('health.counters'));
  await r2.step(plistOf([driver(7, 'disk8', full({ rops: 50 })), driver(9, 'disk9', full())]), usbPlist([]));
  assert.equal(JSON.stringify(r2.state.get('health.counters')), before);
  assert.equal(r2.rows().length, 1);
  assert.equal(r2.rows()[0].last_at, r2.clock.t - 60_000);
  assert.match(r2.c.now().error ?? '', /refused/);
});

test('totals that went down are a disk that left and came back within the minute', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 1000 }))]), usbPlist([{ loc: 1, serial: 'S1', drivers: [7] }]));
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 3 }))]), usbPlist([{ loc: 1, serial: 'S1', drivers: [7] }]));
  const rows = r.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ended_how, 'gone');
  assert.equal(rows[1].unit_id, rows[0].unit_id);
});

test('the Mac restarting ends every row as "the Mac restarted"', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full()), driver(8, 'disk9', full())]), usbPlist([]));
  // A new Core on a Mac that started again: another start time, new registry ids.
  const r2 = rig({ db: r.db });
  r2.clock.t = r.clock.t + 300_000;
  r2.answers.boot = ok('{ sec = 1763899999, usec = 1 } Sun Nov 23 12:13:19 2026\n');
  await r2.step(plistOf([driver(70, 'disk8', full()), driver(80, 'disk9', full())]), usbPlist([]));
  const rows = r2.rows();
  assert.deepEqual(rows.slice(0, 2).map((x) => x.ended_how), ['mac-restart', 'mac-restart']);
  assert.equal(rows[2].seen_after, 1763899999000);
});

test('a disk that comes back under another device number keeps its history (the same serial)', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([{ loc: 1, serial: 'SER-A', drivers: [7] }]));
  await r.step(plistOf([]).replace('<array></array>', '<array></array>'), undefined);
  await r.step(plistOf([driver(77, 'disk12', full())]), usbPlist([{ loc: 2, serial: 'SER-A', drivers: [77] }]));
  const rows = r.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].unit_id, rows[0].unit_id);
  assert.equal(r.units().length, 1);
  assert.equal(r.units()[0].tied_by, 'serial');
  assert.equal(r.units()[0].location, 2);
});

test('two bridges that print the same serial are not one disk: place and size decide, and only when the old row has ended', async () => {
  const r = rig();
  const both = usbPlist([{ loc: 1, serial: 'SAME', drivers: [7] }, { loc: 2, serial: 'SAME', drivers: [8] }]);
  await r.step(plistOf([driver(7, 'disk8', full()), driver(8, 'disk9', full())]), both);
  assert.equal(r.units().length, 2);
  assert.deepEqual(r.units().map((u) => u.serial_key), [null, null]);
  // The first one re-attaches at its place while the second is still there: place and size find the first drive.
  await r.step(plistOf([driver(8, 'disk9', full())]), both);
  await r.step(plistOf([driver(70, 'disk10', full()), driver(8, 'disk9', full())]), usbPlist([{ loc: 1, serial: 'SAME', drivers: [70] }, { loc: 2, serial: 'SAME', drivers: [8] }]));
  const rows = r.rows();
  assert.equal(rows[2].unit_id, rows[0].unit_id);
  assert.equal(r.units().find((u) => u.unit_id === rows[0].unit_id)!.tied_by, 'place-and-size');
  // A third bridge at the place of a drive whose row is open is a new drive.
  await r.step(plistOf([driver(70, 'disk10', full()), driver(8, 'disk9', full()), driver(90, 'disk11', full())]), usbPlist([{ loc: 1, serial: 'SAME', drivers: [70, 90] }, { loc: 2, serial: 'SAME', drivers: [8] }]));
  assert.equal(r.units().length, 3);
});

test('a USB question that fails leaves the disk waiting with its first totals; at the tenth try its history begins as "new", and nothing it read is lost', async () => {
  const r = rig();
  const fail: MacAnswer = { ok: false, why: 'cut', ms: 10_000 };
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 100, rbytes: 1e9 }))]), fail);
  assert.equal(r.rows().length, 0);
  const w = r.state.get<{ waiting: Record<string, { tries: number; totals: number[] }> }>('health.counters')!.waiting['7'];
  assert.equal(w.tries, 1);
  assert.equal(w.totals[6], 100);
  for (let i = 2; i <= 10; i++) await r.step(plistOf([driver(7, 'disk8', full({ rops: 100 * i, rbytes: 1e9 * i }))]), fail);
  assert.equal(r.rows().length, 1);
  assert.deepEqual([r.units()[0].bus, r.units()[0].tied_by], ['unknown', 'new']);
  assert.equal(r.rows()[0].first_at, T0 + 60_000);
  const sum = r.hours().reduce((s, h) => s + (h.read_ops as number), 0);
  assert.equal(sum, 900);
});

test('a disk not below any USB device is "not on USB" and sampled like any other', async () => {
  const r = rig();
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(7, 'disk8', full())]), usbPlist([{ loc: 1, serial: 'S', drivers: [7] }]));
  assert.deepEqual(r.units().map((u) => u.bus), ['not-usb', 'usb']);
  await r.step(plistOf([driver(1, 'disk0', full({ rops: 5 }), { size: 5e11 }), driver(7, 'disk8', full())]));
  assert.equal(r.hours().filter((h) => h.unit_id === r.units()[0].unit_id).reduce((s, h) => s + (h.read_ops as number), 0), 5);
});

test('the hourly row sums what was read also across minutes nobody sampled; speeds, busy and still minutes come only from minute samples', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  // A minute sample of large reads: 1,000 reads of 1 MiB in 60 s.
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 1000, rbytes: 1000 * 1048576, rtime: 1000 * 8e6 }))]));
  let h = r.hours().at(-1)!;
  assert.equal(h.samples, 1);
  assert.equal(h.busy_minutes, 1);
  assert.equal(h.ms_per_read_p50, 8);
  assert.equal(h.read_mbps_max, Math.round((1000 * 1048576) / 60 / 1e6 * 1000) / 1000);
  // Ten minutes not sampled: the sums still come, nothing else does.
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 6000, rbytes: 6000 * 1048576, rtime: 6000 * 8e6 }))]), undefined, 600_000);
  h = r.hours().at(-1)!;
  assert.equal(h.read_ops, 6000);
  assert.equal(h.samples, 1);
  assert.equal(h.busy_minutes, 1);
  // A still minute and a touched one.
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 6000, rbytes: 6000 * 1048576, rtime: 6000 * 8e6 }))]));
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 6003, rbytes: 6000 * 1048576, rtime: 6000 * 8e6 }))]));
  h = r.hours().at(-1)!;
  assert.deepEqual([h.samples, h.busy_minutes, h.touch_minutes, h.idle_run_max], [3, 1, 1, 1]);
});

test("the first busy minute after standing still longer than the Mac's disk sleep time is a wake-up and stays out of the milliseconds; with the sleep time not known none is counted", async () => {
  for (const sleepMin of [3, null]) {
    const r = rig();
    await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
    r.c.noteFacts({ at: r.clock.t, disks: [], diskSleepMinutes: sleepMin });
    for (let i = 0; i < 4; i++) await r.step(plistOf([driver(7, 'disk8', full())]));
    await r.step(plistOf([driver(7, 'disk8', full({ rops: 100, rtime: 100 * 500e6 }))]));
    await r.step(plistOf([driver(7, 'disk8', full({ rops: 200, rtime: 100 * 500e6 + 100 * 9e6 }))]));
    const wakes = r.hours().reduce((s, h) => s + (h.wakes as number), 0);
    const p50 = r.hours().at(-1)!.ms_per_read_p50;
    if (sleepMin) {
      assert.equal(wakes, 1);
      assert.equal(p50, 9, 'the wake-up minute (500 ms a read) is left out');
    } else {
      assert.equal(wakes, 0);
      assert.equal(p50, (500 + 9) / 2);
    }
  }
});

test('a rise of an error counter is one event of the counters and an hourly count; nothing is told', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  await r.step(plistOf([driver(7, 'disk8', full({ rerr: 2, werr: 1 }))]));
  const ev = r.db.prepare('SELECT kind, source, n, detail, counted FROM disk_events').all() as Record<string, unknown>[];
  assert.deepEqual(ev.map((e) => ({ ...e })), [{ kind: 'io-error', source: 'counters', n: 3, detail: '{"read":2,"write":1}', counted: null }]);
  assert.deepEqual([r.hours().at(-1)!.read_errors, r.hours().at(-1)!.write_errors], [2, 1]);
  assert.equal((r.db.prepare('SELECT COUNT(*) AS n FROM disk_told').get() as { n: number }).n, 0);
});

test('no sample is taken while somebody watches; the first one after the viewing sees a disk that left meanwhile, and a new one is "seen after" the last sample before the viewing', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  const before = r.clock.t;
  r.state.set('viewing.state', { on: true, since: r.clock.t + 1 });
  for (let i = 0; i < 5; i++) await r.step(plistOf([driver(7, 'disk8', full())]));
  assert.equal(r.calls.filter((c) => c.startsWith('counters:')).length, 1);
  assert.equal((r.db.prepare("SELECT held FROM disk_reader_hours WHERE reader = 'counters'").all() as { held: number }[]).reduce((s, x) => s + x.held, 0), 5);
  assert.match(countersLine(r.c.now()).state, /^held: somebody is watching \(last sample/);
  r.answers.counters = [];
  r.state.set('viewing.state', { on: false });
  await r.step(plistOf([driver(9, 'disk9', full())]), usbPlist([]));
  const rows = r.rows();
  assert.equal(rows[0].ended_how, 'gone');
  assert.equal(rows[1].seen_after, before);
});

test('after six hours of one viewing a sample is taken once in half an hour', async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  r.state.set('viewing.state', { on: true, since: r.clock.t - 6 * 3_600_000 - 60_000 });
  let runs = 0;
  for (let i = 0; i < 60; i++) {
    r.answers.counters = [ok(plistOf([driver(7, 'disk8', full())]))];
    const n = r.calls.length;
    r.clock.t += 60_000;
    await r.c.tick();
    if (r.calls.slice(n).some((c) => c.startsWith('counters:'))) runs++;
  }
  assert.equal(runs, 2);
});

test('a tick that comes while a read is out starts nothing', async () => {
  const r = rig();
  let release: (a: MacAnswer) => void = () => {};
  r.answers.counters.push(() => new Promise<MacAnswer>((res) => (release = res)));
  const first = r.c.tick();
  await new Promise((res) => setImmediate(res));
  await r.c.tick();
  assert.equal(r.calls.filter((c) => c.startsWith('counters:')).length, 1);
  release(ok(plistOf([driver(7, 'disk8', full())])));
  await first;
});

test('a disk just attached is asked about at that tick, the next and five minutes later, only while it is not tied, then never; the first sample after Core started asks about nothing; a held turn asks nothing later', async () => {
  const roles = roleMap([['AAAA-1', 'Main'], ['BBBB-2', 'disk 2']]);
  const r = rig({ roles });
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  assert.equal(r.factsAsked(), 0, 'the first sample after the start asks nothing');
  const xml = plistOf([driver(7, 'disk8', full()), driver(9, 'disk9', full())]);
  await r.step(xml, usbPlist([]));
  assert.equal(r.factsAsked(), 1);
  await r.step(xml);
  assert.equal(r.factsAsked(), 2);
  for (let i = 0; i < 2; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 2);
  await r.step(xml);
  await r.step(xml);
  assert.equal(r.factsAsked(), 3, 'five minutes after the first ask');
  for (let i = 0; i < 5; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 3, 'then never');
  // A disk tied by the first answer is not asked about again.
  const r2 = rig({ roles });
  await r2.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  await r2.step(xml, usbPlist([]));
  r2.c.noteFacts({ at: r2.clock.t, disks: [{ volumeId: 'BBBB-2', device: 'disk9s1', whole: 'disk9', volumeName: 'Second', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  r2.c.noteFacts({ at: r2.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  await r2.step(xml);
  assert.equal(r2.factsAsked(), 1);
  // A held turn asks nothing then, nor later.
  const r3 = rig({ roles });
  await r3.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  await r3.step(xml, usbPlist([]));
  r3.state.set('viewing.state', { on: true, since: r3.clock.t });
  await r3.step(xml);
  r3.state.set('viewing.state', { on: false });
  r3.answers.counters = [];
  for (let i = 0; i < 6; i++) await r3.step(xml);
  assert.equal(r3.factsAsked(), 1);
});

test('the ask runs in its own flight: a facts answer that takes 30 seconds skips no minute sample', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  const r = rig({ roles, facts: () => new Promise(() => {}) });
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  const xml = plistOf([driver(7, 'disk8', full()), driver(9, 'disk9', full())]);
  await r.step(xml, usbPlist([]));
  await r.step(xml);
  assert.equal(r.factsAsked(), 2);
  assert.equal(r.calls.filter((c) => c.startsWith('counters:')).length, 3);
});

test("a disk whose partitions appear one sample later is still found by its partition (its device names grow, never shrink while the row is open), and a volume the Mac did not know at the first look is tied a minute later", async () => {
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full(), { parts: 0 })]), usbPlist([]));
  assert.equal(r.rows()[0].bsd_under, ' disk8 ');
  await r.step(plistOf([driver(7, 'disk8', full(), { parts: 2 })]));
  await r.step(plistOf([driver(7, 'disk8', full(), { parts: 1 })]));
  assert.equal(r.rows()[0].bsd_under, ' disk8 disk8s1 disk8s2 ');
  assert.equal(seam.attachAt(r.db, 'disk8s2', r.clock.t)?.id, r.rows()[0].id);
  r.c.noteFacts({ at: r.clock.t, disks: [], diskSleepMinutes: null });
  assert.equal(r.rows()[0].volume_id, null);
  r.c.noteFacts({ at: r.clock.t + 60_000, disks: [{ volumeId: 'aaaa-1', device: 'disk8s2', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: null });
  assert.equal(r.rows()[0].volume_id, 'AAAA-1');
});

test('a row gets its volume from the facts answer, also from one that comes later with a report, an APFS volume through its physical store; an answer older than the row is not used; "could not find out" ties nothing and ends nothing', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  const r = rig({ roles, facts: async () => null });
  await r.step(plistOf([driver(7, 'disk4', full(), { apfs: 'disk5' })]), usbPlist([]));
  const first = r.rows()[0].first_at as number;
  const fact = { volumeId: 'AAAA-1', device: 'disk5s1', whole: 'disk5', volumeName: 'Main', fsType: 'apfs', stores: ['disk4s2'], bus: 'USB' };
  r.c.noteFacts({ at: first - 1, disks: [fact], diskSleepMinutes: 10 });
  assert.equal(r.rows()[0].volume_id, null, 'an answer older than the row');
  await r.step(plistOf([driver(7, 'disk4', full(), { apfs: 'disk5' }), driver(9, 'disk9', full())]), usbPlist([]));
  assert.equal(r.rows()[0].ended_at, null, 'a null answer ends nothing');
  r.c.noteFacts({ at: r.clock.t, disks: [{ ...fact, device: 'disk99s1' }], diskSleepMinutes: 10 });
  assert.equal(r.rows()[0].volume_id, 'AAAA-1', 'by its store');
  assert.equal(r.rows()[0].fs_type, 'apfs');
  assert.equal(r.rows()[0].name_key, seam.key16('Main'));
  assert.equal(r.state.get<{ factsAt: number }>('health.counters')!.factsAt, r.clock.t);
});

test('the "!!" "not known as such" comes only when the Mac answered about the volumes after the disk came; a row nobody asked about yet is counted, not marked', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  const r = rig({ roles });
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([{ loc: 1, serial: 'S1', drivers: [7] }]));
  r.clock.t += 5 * 60_000;
  let line = countersLine(r.c.now());
  assert.match(line.detail!, /rows not tied to a volume: 1/);
  assert.ok(!line.broken.some((b) => /not known as such/.test(b)));
  r.c.noteFacts({ at: r.clock.t, disks: [], diskSleepMinutes: 10 });
  line = countersLine(r.c.now());
  assert.ok(line.broken.some((b) => /^a disk of the library has been attached for 5 minutes and is not known as such$/.test(b)), line.broken.join('|'));
});

test('the "!!" "not known as such" never names the Mac\'s own disk: a library disk unplugged or dropped off the USB bus leaves only the internal disk untied, and nothing is marked', async () => {
  const roles = roleMap([['AAAA-1', 'Main'], ['BBBB-2', 'Second']]);
  const r = rig({ roles });
  const disks = plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(7, 'disk8', full())]);
  await r.step(disks, usbPlist([{ loc: 1, serial: 'S1', drivers: [7] }]));
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  r.clock.t += 30 * 60_000;
  await r.step(disks);
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  const now = r.c.now();
  assert.equal(now.untied, 1, 'the internal disk is still counted as not tied');
  assert.equal(now.notAsSuch, null);
  assert.ok(!countersLine(now).broken.some((b) => /not known as such/.test(b)), countersLine(now).broken.join('|'));
});

test('the "!!" "not known as such" leaves out a drive last tied to a volume that is not a library disk, and names a drive last tied to the missing library disk, with its own age', async () => {
  const roles = roleMap([['AAAA-1', 'Main'], ['BBBB-2', 'Second']]);
  const r = rig({ roles });
  const usb = (devs: { serial: string; id: number }[]) => usbPlist(devs.map((d, i) => ({ loc: i + 1, serial: d.serial, drivers: [d.id] })));
  // The Mac's own disk and a spare USB disk (a volume with no role) from the start; Second comes and goes.
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(5, 'disk5', full()), driver(9, 'disk9', full())]), usb([{ serial: 'SP', id: 5 }, { serial: 'S2', id: 9 }]));
  r.c.noteFacts({ at: r.clock.t, disks: [
    { volumeId: 'ZZZZ-9', device: 'disk5s1', whole: 'disk5', volumeName: 'Spare', fsType: 'hfs', stores: [], bus: 'USB' },
    { volumeId: 'BBBB-2', device: 'disk9s1', whole: 'disk9', volumeName: 'Second', fsType: 'hfs', stores: [], bus: 'USB' },
  ], diskSleepMinutes: 10 });
  // Both USB disks drop off the bus and come back under new numbers; the Mac's next answer names neither.
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 })]), usb([]));
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(6, 'disk6', full()), driver(10, 'disk10', full())]), usb([{ serial: 'SP', id: 6 }, { serial: 'S2', id: 10 }]));
  const back = r.clock.t;
  r.clock.t += 20 * 60_000;
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(6, 'disk6', full()), driver(10, 'disk10', full())]));
  r.c.noteFacts({ at: r.clock.t, disks: [], diskSleepMinutes: 10 });
  const now = r.c.now();
  assert.equal(now.untied, 3);
  assert.equal(now.notAsSuch, Math.round((r.clock.t - back) / 60_000), 'the age of Second\'s drive, not of the Mac\'s own disk');
  assert.ok(countersLine(now).broken.some((b) => b === `a disk of the library has been attached for ${now.notAsSuch} minutes and is not known as such`));
  // Second's drive gets its volume back: the spare disk alone is never marked.
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'BBBB-2', device: 'disk10s1', whole: 'disk10', volumeName: 'Second', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  r.clock.t += 10 * 60_000;
  await r.step(plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(6, 'disk6', full()), driver(10, 'disk10', full())]));
  r.c.noteFacts({ at: r.clock.t, disks: [], diskSleepMinutes: 10 });
  assert.equal(r.c.now().notAsSuch, null);
});

test('a library copy\'s target is "copy target" and is sampled; after the switch the same drive is "Main" (roles are read when printed, not stored)', async () => {
  let roles = roleMap([['AAAA-1', 'Main'], ['CCCC-3', 'copy target', 'copy-target']]);
  const r = rig();
  (r.c as unknown as { d: { roles: () => Map<string, DiskRole> } }).d.roles = () => roles;
  await r.step(plistOf([driver(7, 'disk8', full()), driver(9, 'disk9', full())]), usbPlist([]));
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }, { volumeId: 'CCCC-3', device: 'disk9s1', whole: 'disk9', volumeName: 'Cedar', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  assert.match(countersLine(r.c.now()).state, /2 disk\(s\) sampled at .* \(Main, copy target\)$/);
  roles = roleMap([['CCCC-3', 'Main'], ['AAAA-1', 'old library disk', 'copy-source']]);
  assert.match(countersLine(r.c.now()).state, /\(Main, old library disk\)$/);
});

test('the wake time this Mac does not print is "not readable", and the start time is still read', () => {
  assert.equal(parseBoot('{ sec = 1763884872, usec = 512345 } Sun Nov 23 08:01:12 2026'), 1763884872000);
  assert.equal(parseBoot(''), null);
  assert.equal(parseBoot('kern.waketime: unknown oid'), null);
  return (async () => {
    const r = rig();
    await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
    const text = r.c.countersSection();
    assert.match(text, /the Mac started 2025-11-23 08:01:12 UTC · woke: could not be read \(kern\.waketime: failed, exit code 1\)/);
  })();
});

test('State now: "not known since" after ten minutes without a sample marks it; nothing is marked during a viewing; "not running" off a Mac and when the start failed', async () => {
  assert.deepEqual(countersLine(undefined), { machine: 'Disk health: counters', state: 'not running (not a Mac)', broken: [] });
  const r = rig();
  await r.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  for (let i = 0; i < 11; i++) await r.step({ ok: false, why: 'cut', ms: 5000 });
  let line = countersLine(r.c.now());
  assert.match(line.state, /^not known since/);
  assert.ok(line.broken.some((b) => /^no sample for 11 minutes \(no answer within its limit\)$/.test(b)), line.broken.join('|'));
  // A long viewing: held time is not "no sample".
  const v = rig();
  await v.step(plistOf([driver(7, 'disk8', full())]), usbPlist([]));
  v.state.set('viewing.state', { on: true, since: v.clock.t });
  for (let i = 0; i < 30; i++) await v.step(plistOf([driver(7, 'disk8', full())]));
  line = countersLine(v.c.now());
  assert.deepEqual(line.broken, []);
  // A database without step 1's tables: the start gives a stop that does nothing, State now says why with "!!".
  const { DatabaseSync } = await import('node:sqlite');
  const bare = new DatabaseSync(':memory:');
  bare.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const stop = startDiskCounters({ db: bare as never, state: new StateStore(bare as never), roles: () => new Map(), facts: async () => null, log: () => {} });
  try {
    stop();
    line = countersLine(dc.diskCounters.instance?.now());
    assert.match(line.state, /^not running \(no such table: disk_attach\)$/);
    assert.equal(line.broken.length, 1);
  } finally {
    dc.diskCounters.instance = null;
  }
});

test("State now's other marks: the cost, a reader's program that did not end, a disk not asked about, too many new drives", async () => {
  const now = T0 + 3_600_000;
  const base = { notRunning: null, now, upMs: 3_600_000, at: now - 30_000, sampled: ['Main'], notKnown: null, held: false, heldMs: 0, hourRuns: 60, hourMs: 1_900, reattached: [], knownBy: { serial: 1, place: 0, fresh: 0 }, untied: 0, sleepMin: 10, stuckSince: null, waitingSince: null, newUnits24: 0, attachedNow: 1, notAsSuch: null, error: null };
  assert.deepEqual(countersLine(base).broken, []);
  assert.equal(countersLine(base).detail, '60 samples, 1.9 s in the last hour; re-attached in 24 hours: none; known by: serial 1, place and size 0, new 0; rows not tied to a volume: 0; disk sleep 10 min');
  assert.deepEqual(countersLine({ ...base, hourMs: 61_000 }).broken, ['the counters cost 61 s in the last hour']);
  assert.deepEqual(countersLine({ ...base, stuckSince: now - 3 * 60_000 }).broken, ["a reader's program has not ended 3 minutes after it was killed"]);
  assert.deepEqual(countersLine({ ...base, waitingSince: now - 16 * 60_000 }).broken, ['a disk attached for 16 minutes is still not asked about']);
  assert.deepEqual(countersLine({ ...base, newUnits24: 3, attachedNow: 2 }).broken, ['3 new drives in 24 hours for 2 disks']);
  // None of them in Core's first five minutes.
  assert.deepEqual(countersLine({ ...base, upMs: 60_000, hourMs: 61_000, waitingSince: now - 16 * 60_000, newUnits24: 3, attachedNow: 2 }).broken, []);
  // And the waiting one, reached through the sampler: a USB question that never answers.
  const r = rig();
  r.answers.usb = [{ ok: false, why: 'busy', ms: 0 }];
  for (let i = 0; i < 17; i++) await r.step(plistOf([driver(7, 'disk8', full())]));
  r.clock.t += 5 * 60_000;
  assert.ok(countersLine(r.c.now()).broken.some((b) => /still not asked about/.test(b)));
});

test('re-attached in 24 hours is said per role', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  const r = rig({ roles });
  const usb = (id: number) => usbPlist([{ loc: 1, serial: 'S1', drivers: [id] }]);
  await r.step(plistOf([driver(7, 'disk8', full())]), usb(7));
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  await r.step(plistOf([]), undefined);
  await r.step(plistOf([driver(8, 'disk9', full())]), usb(8));
  assert.match(countersLine(r.c.now()).detail!, /re-attached in 24 hours: Main once/);
});

test('the two report sections print roles, device numbers and figures: a fixture full of names, serials and products leaves none of them in State now or the report', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  const r = rig({ roles });
  const name = '<key>IORegistryEntryName</key><string>Birch Private Disk</string><key>Product Name</key><string>Alder Secret 9000</string>';
  const usb = usbPlist([{ loc: 0x01100000, serial: 'WX12SECRET34', product: 'Alder Secret 9000', drivers: [7], smart: true }]);
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 10 }), { extra: name })]), usb);
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'AAAA-1', device: 'disk8s1', whole: 'disk8', volumeName: 'Cedar Home Movies', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  await r.step(plistOf([driver(7, 'disk8', full({ rops: 99, rbytes: 99e6 }), { extra: name })]));
  const text = [JSON.stringify(countersLine(r.c.now())), r.c.countersSection(), r.c.historySection()].join('\n');
  for (const secret of ['Birch', 'Alder', 'Cedar', 'SECRET', 'WX12', 'AAAA-1', 'Private']) assert.ok(!text.includes(secret), `never printed: ${secret}\n${text}`);
  assert.match(text, /Main: disk8 \(under it disk8s1 disk8s2\) · on USB at 0x01100000, no hub · 24\.0 TB · reads 99/);
  assert.match(text, /Main: place 0x01100000 · no hub · a serial is printed, no other disk prints the same · 1 product string\(s\) · "SMART Capable" printed true · keys: IOObjectClass, IORegistryEntryChildren, USB Product Name, USB Serial Number, locationID/);
  assert.match(text, /drives: 1 \(known by: serial 1, place and size 0, new 0\); new in 7 days: 1; days with samples: 1/);
  assert.match(text, /Main: attached, seen first 2026-11-23 09:01 UTC as disk8 \(which volume: known since 09:01\)/);
  assert.match(text, /\n {2}Main {15}09:00 {2}0\.1 · 0\.0 · -\/- · 2 · - · 1\/0\/1 · 0 · 0 · 0\/0/);
  // Nothing private is stored either: product strings and serials are keys.
  const stored = JSON.stringify([r.units(), r.rows(), r.state.get('health.counters')]);
  for (const secret of ['Alder', 'SECRET', 'Cedar', 'Birch']) assert.ok(!stored.includes(secret), `never stored: ${secret}`);
});

test('rows past their time are dropped (400 days, 90 days), and never a drive or an attach row', async () => {
  const r = rig();
  const now = T0;
  const h = Math.floor(now / 3_600_000);
  r.db.prepare("INSERT INTO disk_units (unit_id, bus, tied_by, first_at, last_at) VALUES (1, 'usb', 'new', 0, 0)").run();
  r.db.prepare("INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, first_at, last_at, ended_at, ended_how) VALUES (1, 1, 'disk8', ' disk8 ', 0, 0, 1, 'gone')").run();
  r.db.prepare('INSERT INTO disk_io_hours (unit_id, hour) VALUES (1, ?), (1, ?)').run(h - 401 * 24, h - 399 * 24);
  r.db.prepare("INSERT INTO disk_events (at, last_at, kind, source, fold) VALUES (?, ?, 'io-error', 'counters', 'a'), (?, ?, 'io-error', 'counters', 'b'), (?, ?, 'media', 'log', 'c')").run(now - 401 * 864e5, now - 401 * 864e5, now - 10 * 864e5, now - 10 * 864e5, now - 401 * 864e5, now - 401 * 864e5);
  r.db.prepare("INSERT INTO disk_reader_hours (reader, hour) VALUES ('counters', ?), ('usb', ?), ('log', ?)").run(h - 91 * 24, h - 89 * 24, h - 91 * 24);
  r.c.prune(now);
  const count = (sql: string) => (r.db.prepare(sql).get() as { n: number }).n;
  assert.equal(count('SELECT COUNT(*) AS n FROM disk_io_hours'), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM disk_events WHERE source = 'counters'"), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM disk_events WHERE source = 'log'"), 1, "the log watch's rows are its own to drop");
  assert.equal(count("SELECT COUNT(*) AS n FROM disk_reader_hours WHERE reader IN ('counters', 'usb')"), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM disk_reader_hours WHERE reader = 'log'"), 1);
  assert.equal(count('SELECT COUNT(*) AS n FROM disk_units'), 1);
  assert.equal(count('SELECT COUNT(*) AS n FROM disk_attach'), 1);
});

test('the USB answer: a device behind a hub knows its hub, a missing name is "not printed", and a wrong shape is kept as a shape', () => {
  const p = parseUsb(usbPlist([{ loc: 0x02100000, below: [{ loc: 0x02130000, drivers: [8] }] }]));
  assert.ok(p.ok);
  const x = dc.usbOf(p, 8);
  assert.deepEqual([x.bus, x.location, x.hub, x.serialKey], ['usb', 0x02130000, 0x02100000, null]);
  assert.equal(dc.usbOf(p, 99).bus, 'not-usb');
  const bad = parseUsb('<plist version="1.0"><string>x</string></plist>');
  assert.deepEqual(bad, { ok: false, shape: ['top: string (expected an array)'] });
  assert.deepEqual(parseUsb(''), { ok: false, shape: ['empty answer'] });
});

// Nov 23-24: the library copy's source disk ("Main") stayed "which volume: not known" for about 19 hours while the four
// other disks were tied, and State now marked it. The Mac's answer about Main's volume did not come within its limit
// (diskutil waits behind a disk busy with the copy: "the Mac did not answer within its limit" in every report that day),
// and nothing asked again until the owner's next report. A library disk left untied is now asked about again.
test('a library disk whose volume the Mac did not say in time (a disk busy with a copy) is asked about again every twenty minutes until it is tied, then never', async () => {
  const roles = roleMap([['AAAA-1', 'Main'], ['CCCC-3', 'disk 3']]);
  const fact = (id: string, dev: string) => ({ volumeId: id, device: `${dev}s2`, whole: dev, volumeName: id === 'AAAA-1' ? 'Main' : 'Third', fsType: 'hfs', stores: [], bus: 'USB' });
  let busy = true;
  let c: InstanceType<typeof DiskCounters> | null = null;
  let clockT = () => 0;
  const r = rig({
    roles,
    // Like the real reader (askDiskWhat): every answer reaches the counters. Main's comes only once its disk is not busy.
    facts: async () => {
      const f = { at: clockT(), disks: busy ? [fact('CCCC-3', 'disk9')] : [fact('AAAA-1', 'disk4'), fact('CCCC-3', 'disk9')], diskSleepMinutes: 10 };
      c!.noteFacts(f);
      return f;
    },
  });
  c = r.c;
  clockT = () => r.clock.t;
  const xml = plistOf([driver(4, 'disk4', full()), driver(9, 'disk9', full())]);
  const usb = usbPlist([{ loc: 1, serial: 'S1', drivers: [4] }, { loc: 2, serial: 'S3', drivers: [9] }]);
  await r.step(xml, usb);
  assert.equal(r.factsAsked(), 0, 'the first sample after the start asks nothing');
  // The report's own ask (at 15:01 that day, the disks attached since 14:09): disk 3 is tied, Main's answer did not
  // come in time.
  r.clock.t += 50 * 60_000;
  r.c.noteFacts({ at: r.clock.t, disks: [fact('CCCC-3', 'disk9')], diskSleepMinutes: 10 });
  const tiedOf = () => r.rows().map((x) => x.volume_id);
  assert.deepEqual(tiedOf(), [null, 'CCCC-3']);
  assert.ok(countersLine(r.c.now()).broken.some((b) => /not known as such/.test(b)));
  // Minute samples go on: within twenty minutes the counters ask again, and not every minute.
  for (let i = 0; i < 20; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 1, 'asked again once in twenty minutes');
  assert.deepEqual(tiedOf(), [null, 'CCCC-3'], 'still busy: still not said');
  for (let i = 0; i < 20; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 2);
  // The disk is less busy: the next ask ties it, the mark goes, and nothing more is asked.
  busy = false;
  for (let i = 0; i < 20; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 3);
  assert.deepEqual(tiedOf(), ['AAAA-1', 'CCCC-3']);
  assert.ok(!countersLine(r.c.now()).broken.some((b) => /not known as such/.test(b)));
  for (let i = 0; i < 60; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 3, 'tied: never asked again');
});

test('nothing is asked again for a disk that is no library disk, nor for the Mac\'s own disk, nor while somebody watches', async () => {
  const roles = roleMap([['AAAA-1', 'Main']]);
  // Main is not attached; a spare USB disk once tied to another volume, and the Mac's own disk, are.
  const r = rig({ roles, facts: async () => null });
  const xml = plistOf([driver(1, 'disk0', full(), { size: 5e11 }), driver(5, 'disk5', full())]);
  await r.step(xml, usbPlist([{ loc: 1, serial: 'SP', drivers: [5] }]));
  r.c.noteFacts({ at: r.clock.t, disks: [{ volumeId: 'SPARE-9', device: 'disk5s2', whole: 'disk5', volumeName: 'Spare', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 });
  for (let i = 0; i < 90; i++) await r.step(xml);
  assert.equal(r.factsAsked(), 0);
  // Main attached but not tied, while somebody watches: no turn runs, so nothing is asked.
  const r2 = rig({ roles, facts: async () => null });
  const xml2 = plistOf([driver(4, 'disk4', full())]);
  await r2.step(xml2, usbPlist([{ loc: 1, serial: 'S1', drivers: [4] }]));
  r2.c.noteFacts({ at: r2.clock.t, disks: [], diskSleepMinutes: 10 });
  r2.state.set('viewing.state', { on: true, since: r2.clock.t });
  for (let i = 0; i < 60; i++) await r2.step(xml2);
  assert.equal(r2.factsAsked(), 0);
});
