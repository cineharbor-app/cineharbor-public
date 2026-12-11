import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'diskwhat-'));
const { askDiskWhat, askDiskFacts, diskWhatLines, diskWhatOptions, macReadOnce, readDiskWhat } = await import('../src/system/diskwhat.ts');
const { diskRoles } = await import('../src/system/diskwatchseam.ts');

// Nov 23: the report said nothing about what the library disks are (a model, a cable, whether the Mac can read their
// health), so a disk that drops off could not be told from its kind or its connection.

/** A property list as `diskutil info -plist` writes it: a dict of Apple's documented keys. */
const plist = (pairs: Record<string, string | number | boolean | Record<string, string>[]>) => {
  const v = (x: unknown): string =>
    typeof x === 'boolean' ? (x ? '<true/>' : '<false/>')
    : typeof x === 'number' ? `<integer>${x}</integer>`
    : Array.isArray(x) ? `<array>${x.map((d) => `<dict>${Object.entries(d).map(([k, s]) => `<key>${k}</key><string>${s}</string>`).join('')}</dict>`).join('')}</array>`
    : `<string>${x}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${Object.entries(pairs).map(([k, x]) => `\t<key>${k}</key>\n\t${v(x)}`).join('\n')}
</dict>
</plist>
`;
};

// The main disk: an APFS volume on a USB hard disk whose bridge does not pass S.M.A.R.T. on.
const mainVolume = plist({ DeviceIdentifier: 'disk5s1', VolumeName: 'Alder', MountPoint: '/Volumes/Alder 1', VolumeUUID: '1111-AAAA', FilesystemType: 'apfs', FilesystemName: 'APFS', ParentWholeDisk: 'disk5', APFSPhysicalStores: [{ APFSPhysicalStore: 'disk4s2' }], TotalSize: 24000000000000 });
const mainWhole = plist({ DeviceIdentifier: 'disk4', MediaName: 'Elements 25A3', IORegistryEntryName: 'WD Elements 25A3 Media', BusProtocol: 'USB', SMARTStatus: 'Not Supported', SolidState: false, TotalSize: 24000476807168, Internal: false, DiskUUID: 'SERIAL-LIKE-0001' });
// The second disk: an SSD on Thunderbolt, Mac OS Extended, whose health the Mac reads.
const secondVolume = plist({ DeviceIdentifier: 'disk6s2', VolumeName: 'Birch', MountPoint: '/Volumes/Birch', VolumeUUID: '2222-BBBB', FilesystemType: 'hfs', FilesystemName: 'Mac OS Extended (Journaled)', ParentWholeDisk: 'disk6', TotalSize: 3999000000000 });
const secondWhole = plist({ DeviceIdentifier: 'disk6', MediaName: 'Samsung SSD T9', BusProtocol: 'Thunderbolt', SMARTStatus: 'Verified', SolidState: true, TotalSize: 4000787030016 });
const pmset = 'System-wide power settings:\nCurrently in use:\n standby              0\n disksleep            10\n sleep                0\n';

function mac(answers: Record<string, string>, asked: string[] = []) {
  return {
    run: async (cmd: string, args: string[], limitMs: number) => {
      asked.push(`${cmd} ${args.join(' ')} @${limitMs}`);
      assert.ok(Number.isInteger(limitMs) && limitMs > 0, `a whole positive limit, not ${limitMs}`);
      const k = `${cmd} ${args.join(' ')}`;
      if (!(k in answers)) return { stdout: '', stderr: `Could not find disk: ${args.at(-1)}`, code: 1 };
      return { stdout: answers[k], stderr: '', code: 0 };
    },
    dev: () => 0,
  };
}

// The disks Core works with, by volume id: Main and disk 2 of the library, and a copy's target (made-up ids).
const roles = diskRoles({
  remembered: [
    { root: '/Volumes/Alder/CineHarbor', uuid: '1111-aaaa', extra: false },
    { root: '/Volumes/Birch/CineHarbor', uuid: '2222-BBBB', extra: true },
  ],
  extraRoots: ['/Volumes/Birch/CineHarbor'],
  migrate: { phase: 'copying', target: '/Volumes/Cedar', targetUuid: '3333-CCCC', source: '/Volumes/Alder', sourceUuid: '1111-AAAA' },
  erasePending: [],
});
const both = { 'diskutil info -plist 1111-AAAA': mainVolume, 'diskutil info -plist disk4': mainWhole, 'diskutil info -plist 2222-BBBB': secondVolume, 'diskutil info -plist disk6': secondWhole, 'pmset -g': pmset };

test("each disk Core works with is said by its role, asked by its volume id and never by a path: model, connection, health, format, size — never its name, its path or its serial", async () => {
  const asked: string[] = [];
  const lines = await diskWhatLines(roles, { mac: mac(both, asked) });
  assert.deepEqual(lines, [
    'Main: model "Elements 25A3"; connection USB; S.M.A.R.T.: not supported (the Mac cannot read its health through this connection); format APFS; size 24.0 TB; hard disk',
    'disk 2: model "Samsung SSD T9"; connection Thunderbolt; S.M.A.R.T.: supported, the Mac says "Verified"; format Mac OS Extended (Journaled); size 4.0 TB; SSD',
    'copy target: not connected now',
    'disk sleep (the Mac\'s setting): after 10 minutes',
  ]);
  const text = lines.join('\n');
  for (const secret of ['Alder', 'Birch', 'Cedar', '/Volumes', 'SERIAL', '1111-AAAA']) assert.ok(!text.includes(secret), `never printed: ${secret}`);
  // Nothing is asked by a path: no look at a library disk's folder.
  assert.ok(asked.every((a) => !a.includes('/Volumes')), asked.join('\n'));
  // The volume's APFS store leads to the physical disk (the container disk is the Mac's own made-up one).
  assert.ok(asked.some((a) => a.startsWith('diskutil info -plist disk4 ')));
});

test("the facts disk health needs: the volume's own name (not its mount folder '<name> 1'), its device, its whole disk, an APFS volume's physical store, its file system and bus, and the Mac's disk sleep", async () => {
  const w = await readDiskWhat([...roles.keys()], { mac: mac(both), now: () => 5_000 });
  assert.deepEqual(w.facts, {
    at: 5_000,
    diskSleepMinutes: 10,
    disks: [
      { volumeId: '1111-AAAA', device: 'disk5s1', whole: 'disk5', volumeName: 'Alder', fsType: 'apfs', stores: ['disk4s2'], bus: 'USB' },
      { volumeId: '2222-BBBB', device: 'disk6s2', whole: 'disk6', volumeName: 'Birch', fsType: 'hfs', stores: [], bus: 'Thunderbolt' },
    ],
  });
});

test('a disk that is not connected, or that the Mac does not answer about, is one plain line, and the others are still said', async () => {
  const lines = await diskWhatLines(roles, { mac: mac({ 'diskutil info -plist 2222-BBBB': secondVolume, 'pmset -g': 'disksleep 0\n' }) });
  assert.equal(lines[0], 'Main: not connected now');
  assert.match(lines[1], /^disk 2: model not said; connection not said; S\.M\.A\.R\.T\.: not said; format Mac OS Extended \(Journaled\); size 4\.0 TB$/);
  assert.equal(lines.at(-1), "disk sleep (the Mac's setting): never");
});

test('a library disk with no volume id on file is said as not asked, and nothing is asked about it', async () => {
  const asked: string[] = [];
  const lines = await diskWhatLines(new Map(), { mac: mac({ 'pmset -g': pmset }, asked), unfiled: ['Main'] });
  assert.deepEqual(lines, ['Main: no volume id on file: not asked', "disk sleep (the Mac's setting): after 10 minutes"]);
  assert.deepEqual(asked.map((a) => a.split(' @')[0]), ['pmset -g']);
});

test('a disk asked about while the Mac is slow is said as not answered within its limit, and the facts are "could not find out" (null), never "no such disk"', async () => {
  const slow = { run: () => new Promise<never>(() => {}) };
  const t0 = Date.now();
  const one = new Map([...roles].slice(0, 1));
  const w = await readDiskWhat([...one.keys()], { mac: slow, limits: { info: 30, other: 30 }, allMs: 200 });
  assert.equal(w.facts, null);
  const lines = await diskWhatLines(one, { mac: slow, limits: { info: 30, other: 30 }, allMs: 200 });
  assert.ok(Date.now() - t0 < 4_000);
  assert.deepEqual(lines, ['Main: the Mac did not answer within its limit', "disk sleep (the Mac's setting): not known (no answer within its limit)"]);
});

test('two callers at once share one run of the questions', async () => {
  const asked: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const m = mac(both, asked);
  const gated = { run: async (c: string, a: string[], l: number) => (await gate, m.run(c, a, l)) };
  const a = askDiskFacts(roles, { mac: gated });
  const b = askDiskFacts(roles, { mac: gated });
  release();
  const [fa, fb] = await Promise.all([a, b]);
  assert.equal(fa, fb);
  assert.equal(asked.filter((x) => x.startsWith('diskutil info -plist 1111-AAAA')).length, 1);
  // Once it ended, the next caller asks again.
  await askDiskWhat(roles, { mac: m });
  assert.equal(asked.filter((x) => x.startsWith('diskutil info -plist 1111-AAAA')).length, 2);
});

test('every answer reaches the counters, which tie an attached disk to its volume and keep its file system and the disk sleep', async () => {
  const { openDb } = await import('../src/db.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const { DiskCounters, diskCounters } = await import('../src/system/diskcounters.ts');
  const db = openDb(':memory:');
  const state = new StateStore(db);
  db.prepare("INSERT INTO disk_units (unit_id, bus, tied_by, first_at, last_at) VALUES (1, 'usb', 'new', 1000, 1000)").run();
  db.prepare("INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, first_at, last_at) VALUES (1, 77, 'disk4', ' disk4 disk4s1 disk4s2 disk5 disk5s1 ', 1000, 1000)").run();
  const c = new DiskCounters({ db, state, roles: () => roles, facts: async () => null, log: () => {} });
  diskCounters.instance = c;
  try {
    await askDiskWhat(roles, { mac: mac(both) });
  } finally {
    diskCounters.instance = null;
  }
  const row = db.prepare('SELECT volume_id, name_key, fs_type FROM disk_attach').get() as Record<string, string>;
  assert.equal(row.volume_id, '1111-AAAA');
  assert.equal(row.fs_type, 'apfs');
  assert.match(row.name_key, /^[0-9a-f]{16}$/);
  assert.equal(state.get<{ sleepMin: number }>('health.counters')?.sleepMin, 10);
  assert.equal((db.prepare("SELECT runs FROM disk_reader_hours WHERE reader = 'facts'").get() as { runs: number }).runs, 1);
  db.close();
});

test("the real reader's child gets a whole number of milliseconds, a kill nothing ignores and no shell", () => {
  assert.deepEqual(diskWhatOptions(1234.6), { timeout: 1235, killSignal: 'SIGKILL', maxBuffer: 4 << 20, shell: false });
});

test("where the Mac's disk tools are missing (this build machine) the real commands give plain lines and the facts are null, not a failure of the report", async () => {
  // The real `execFile` with the real limits: on Linux diskutil and pmset are not there.
  const w = await readDiskWhat([...roles.keys()], { mac: macReadOnce });
  const lines = await diskWhatLines(roles, { mac: macReadOnce });
  if (process.platform === 'darwin') return;
  assert.equal(w.facts, null);
  assert.deepEqual(lines, ["the Mac's disk tool (diskutil) is not on this machine: nothing to say about the disks", "disk sleep (the Mac's setting): not known (pmset is not on this machine)"]);
});
