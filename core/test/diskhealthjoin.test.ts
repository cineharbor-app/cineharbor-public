// Disk health step 1, the two halves together: the counters' half (diskcounters.ts) writes the attach rows and ties
// them to a volume from the Mac's answer; the log watch (disklog.ts, disksigns.ts) ties a certain sign to a library
// disk through those rows only. Each half's own tests fake the other half's rows; this one lets the counters write
// them, on one real database. Made-up names only (Main, Alder Disk 1000).
import './nodocker.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ch-diskjoin-'));
const { openDb } = await import('../src/db.ts');
const { StateStore } = await import('../src/discovery/candidates.ts');
const { DiskCounters, STAT_NAMES } = await import('../src/system/diskcounters.ts');
const { DiskLog } = await import('../src/system/disklog.ts');
const { compact, localMs, readUntil } = await import('./disklogfakes.ts');
type MacAnswer = import('../src/system/diskwatchseam.ts').MacAnswer;

const MIN = 60_000;
const ok = (stdout: string): MacAnswer => ({ ok: true, stdout, ms: 30 });
const stats = STAT_NAMES.map((k) => `<key>${k}</key><integer>0</integer>`).join('');
/** The registry's answer: the Mac's own disk (driver 3, disk0), and Main (driver 7, disk8 with two partitions) when present. */
const own = `<dict><key>IOObjectClass</key><string>IOBlockStorageDriver</string><key>IORegistryEntryID</key><integer>3</integer><key>Statistics</key><dict>${stats}</dict><key>IORegistryEntryChildren</key><array><dict><key>IOObjectClass</key><string>IOMedia</string><key>BSD Name</key><string>disk0</string><key>Whole</key><true/><key>Size</key><integer>500277790720</integer></dict></array></dict>`;
const drivers = (present: boolean) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><array>${own}${
    present
      ? `<dict><key>IOObjectClass</key><string>IOBlockStorageDriver</string><key>IORegistryEntryID</key><integer>7</integer><key>Statistics</key><dict>${stats}</dict><key>IORegistryEntryChildren</key><array><dict><key>IOObjectClass</key><string>IOMedia</string><key>BSD Name</key><string>disk8</string><key>Whole</key><true/><key>Size</key><integer>24000277250048</integer><key>IORegistryEntryChildren</key><array><dict><key>IORegistryEntryChildren</key><array><dict><key>BSD Name</key><string>disk8s1</string><key>Whole</key><false/></dict><dict><key>BSD Name</key><string>disk8s2</string><key>Whole</key><false/></dict></array></dict></array></dict></array></dict>`
      : ''
  }</array></plist>\n`;
const usb = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><array><dict><key>IOObjectClass</key><string>IOUSBHostDevice</string><key>locationID</key><integer>1</integer><key>USB Serial Number</key><string>S1</string><key>USB Product Name</key><string>Alder Disk 1000</string><key>IORegistryEntryChildren</key><array><dict><key>IOObjectClass</key><string>IOSCSIPeripheralDeviceNub</string><key>IORegistryEntryChildren</key><array><dict><key>IORegistryEntryID</key><integer>7</integer><key>Statistics</key><dict/></dict></array></dict></array></dict></array></plist>\n`;

test("a media error on a library disk is tied through the attach row the counters wrote and tied to its volume, and told once by the disk's name", async () => {
  const db = openDb(':memory:');
  const state = new StateStore(db);
  const clock = { t: Date.UTC(2026, 10, 23, 9, 0, 30) };
  const roles = new Map([['AAAA-1', { watchedAs: 'library', label: 'Main', name: 'Main' } as import('../src/system/diskwatchseam.ts').DiskRole]]);
  let present = false;
  const lane = (name: 'counters' | 'ask') => ({
    run: async (cmd: string, args: string[]): Promise<MacAnswer> => {
      if (name === 'counters') return ok(drivers(present));
      if (cmd === 'ioreg') return ok(usb);
      return args.includes('kern.boottime') ? ok('{ sec = 1763884872, usec = 512345 } Sun Nov 23 08:01:12 2026\n') : { ok: false, why: 'failed', ms: 3, code: 1 };
    },
    reap: async () => 'none',
    stop: () => {},
    stuckSince: () => null as number | null,
  });
  let asked = 0;
  const counters = new DiskCounters({
    db,
    state,
    roles: () => roles,
    // As askDiskWhat does: every answer reaches the counters' noteFacts, whoever asked.
    facts: async () => {
      asked++;
      const f = { at: clock.t, disks: [{ volumeId: 'aaaa-1', device: 'disk8s2', whole: 'disk8', volumeName: 'Main', fsType: 'hfs', stores: [], bus: 'USB' }], diskSleepMinutes: 10 };
      counters.noteFacts(f);
      return f;
    },
    log: () => {},
    now: () => clock.t,
    lanes: { counters: lane('counters'), ask: lane('ask') },
  });
  // Core's first sample sees no disk; the next one sees Main attached and asks the Mac about it (not awaited).
  await counters.tick();
  clock.t += MIN;
  present = true;
  await counters.tick();
  for (let i = 0; i < 20 && !db.prepare('SELECT volume_id FROM disk_attach WHERE volume_id IS NOT NULL').get(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(asked >= 1, 'the attach tick asked the Mac');
  const row = db.prepare("SELECT * FROM disk_attach WHERE bsd = 'disk8'").get() as { volume_id: string; bsd: string; bsd_under: string };
  assert.equal(row.volume_id, 'AAAA-1');
  assert.match(row.bsd_under, / disk8s2 /);

  // The kernel's line about the disk, four minutes ago; the counters keep sampling meanwhile.
  const stamp = clock.t + 2 * MIN;
  const lines = [{ at: stamp, sender: 'IOStorageFamily', words: 'disk8s2: media error.' }];
  for (let i = 0; i < 6; i++) {
    clock.t += MIN;
    await counters.tick();
  }
  readUntil(state, clock.t - 7 * MIN);
  const told: { sign: string; disk: string }[] = [];
  const watch = new DiskLog({
    db,
    state,
    roles: () => roles,
    tell: async (s) => {
      told.push({ sign: s.sign, disk: s.disk });
      return 'sent';
    },
    log: () => {},
    now: () => clock.t,
    run: async (_lane, _cmd, args) => {
      const from = localMs(args[args.indexOf('--start') + 1]);
      const to = localMs(args[args.indexOf('--end') + 1]) + 999;
      const got = lines.filter((e) => e.at >= from && e.at <= to);
      return ok(`Timestamp               Ty Process[PID:TID]\n${got.map(compact).join('\n')}\n`);
    },
    facts: () => null,
  });
  await watch.tick();
  const items = watch.signItems(clock.t);
  assert.equal(items.length, 1, JSON.stringify(db.prepare("SELECT kind, source, volume_id, attach_id FROM disk_events").all()));
  assert.equal(items[0].params?.disk, 'Main');
  assert.equal(items[0].params?.sign, 'media');
  assert.deepEqual(told, [{ sign: 'media', disk: 'Main' }]);
  const ev = db.prepare("SELECT attach_id, volume_id, counted FROM disk_events WHERE source = 'log'").get() as { attach_id: number; volume_id: string; counted: number };
  assert.deepEqual({ ...ev }, { attach_id: (row as unknown as { id: number }).id, volume_id: 'AAAA-1', counted: 1 }, 'tied by the counters\' own row');
});
