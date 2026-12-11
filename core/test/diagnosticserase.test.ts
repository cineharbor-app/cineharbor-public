import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// A made-up home folder, put together here so that no file of the repository holds a path that looks like one.
const HOME_OF_SOMEBODY = ['', 'Users', 'somebody'].join('/');

// The report's section "What an erase would rest on": read-only questions to the Mac, asked through a tool these
// tests replace. Every name and id here is made up.

const plist = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0">${body}</plist>`;
const s = (k: string, v: string) => `<key>${k}</key><string>${v}</string>`;
const n = (k: string, v: number) => `<key>${k}</key><integer>${v}</integer>`;
const b = (k: string, v: boolean) => `<key>${k}</key><${v}/>`;
/** What the section must never print: each made-up answer carries these, as the Mac's real answers can. */
const PRIVATE = `${s('IORegistryEntryName', 'REGNAME-77Q')}${s('SerialNumber', 'SER-0F1E2D')}${s('MediaSerial', 'SER-9A8B7C')}${s('OwnerName', 'somebody')}`;

const part = (id: string, name: string, uuid: string, content = 'Apple_HFS') =>
  `<dict>${s('DeviceIdentifier', id)}${s('Content', content)}${n('Size', 4000000000000)}${s('VolumeName', name)}${s('VolumeUUID', uuid)}${s('DiskUUID', `D-${id}`)}${s('MountPoint', `/Volumes/${name}`)}${PRIVATE}</dict>`;
const whole = (id: string, parts: string, key = 'Partitions') =>
  `<dict>${s('DeviceIdentifier', id)}${s('Content', 'GUID_partition_scheme')}${n('Size', 4000787030016)}${PRIVATE}<key>${key}</key><array>${parts}</array></dict>`;

const LIST_ALL = plist(`<dict>
  <key>AllDisks</key><array><string>disk0</string><string>disk8</string></array>
  <key>AllDisksAndPartitions</key><array>
    ${whole('disk0', `<dict>${s('DeviceIdentifier', 'disk0s2')}${s('Content', 'Apple_APFS')}${n('Size', 500000000000)}</dict>`)}
    ${whole('disk8', part('disk8s2', 'Library Disk', 'V-LIBRARY'))}
    ${whole('disk9', part('disk9s2', 'Library Disk old', 'V-TWIN'))}
    ${whole('disk11', part('disk11s1', 'Spare SSD', 'V-SSD', '41504653-0000-11AA-AA11-00306543ECAC'), 'APFSVolumes')}
    ${whole('disk12', `<dict>${s('DeviceIdentifier', 'disk12s1')}${s('VolumeName', 'Pictures')}${s('MountPoint', `${HOME_OF_SOMEBODY}/Pictures Disk`)}</dict>`)}
  </array>
</dict>`);
const LIST_PHYSICAL = plist(`<dict><key>WholeDisks</key><array><string>disk8</string><string>disk9</string><string>disk10</string></array><key>AllDisks</key><array><string>disk8</string></array></dict>`);
const wholeInfo = (id: string, solid: boolean, virtual = false) =>
  plist(`<dict>${s('DeviceIdentifier', id)}${b('WholeDisk', true)}${b('Internal', false)}${b('RemovableMediaOrExternalDevice', true)}${b('Ejectable', true)}${s('VirtualOrPhysical', virtual ? 'Virtual' : 'Physical')}${s('BusProtocol', 'USB')}${b('SolidState', solid)}${s('MediaName', `Made Up Media ${id}`)}${n('TotalSize', 4000787030016)}${s('Content', 'GUID_partition_scheme')}${PRIVATE}</dict>`);
const volInfo = (id: string, name: string, uuid: string, parent: string) =>
  plist(`<dict>${s('DeviceIdentifier', id)}${s('VolumeName', name)}${s('VolumeUUID', uuid)}${s('ParentWholeDisk', parent)}${s('MountPoint', `/Volumes/${name}`)}${PRIVATE}</dict>`);
const APFS = plist(`<dict><key>Containers</key><array><dict>
  ${s('ContainerReference', 'disk11')}${s('APFSContainerUUID', 'C-SSD')}${PRIVATE}
  <key>PhysicalStores</key><array><dict>${s('DeviceIdentifier', 'disk10s2')}${s('DiskUUID', 'D-STORE')}</dict></array>
  <key>Volumes</key><array><dict>${s('DeviceIdentifier', 'disk11s1')}${s('APFSVolumeUUID', 'V-SSD')}${s('Name', 'Spare SSD')}<key>Roles</key><array><string>Data</string></array>${PRIVATE}</dict></array>
</dict></array></dict>`);
const FILESYSTEMS = plist(`<array><dict>${s('Personality', 'APFS')}${s('Name', 'APFS')}</dict><dict>${s('Personality', 'JHFS+')}</dict><dict>${s('Personality', 'ExFAT')}${PRIVATE}</dict></array>`);
const BACKUP = plist(`<dict><key>Destinations</key><array>
  <dict>${s('Kind', 'Local')}${s('Name', "Somebody's Backup")}${s('MountPoint', '/Volumes/Backup Of Somebody')}${s('ID', 'B-ID-1')}</dict>
  <dict>${s('Kind', 'Network')}${s('Name', 'Attic')}${s('URL', 'afp://somebody@192.168.1.77/attic')}</dict>
</array></dict>`);
const DF = [
  'Filesystem 1024-blocks Used Available Capacity Mounted on',
  '/dev/disk3s1s1 488245288 10000 100000 10% /',
  '/dev/disk8s2 3906000000 50 50 50% /Volumes/Library Disk',
  '/dev/disk9s2 3906000000 50 50 50% /Volumes/Library Disk old',
  '/dev/disk11s1 976000000 50 50 50% /Volumes/Spare SSD',
].join('\n');

const ANSWERS: Record<string, string> = {
  'df -kP': DF,
  'diskutil list -plist': LIST_ALL,
  'diskutil list -plist external physical': LIST_PHYSICAL,
  'diskutil info -plist disk8': wholeInfo('disk8', false),
  'diskutil info -plist disk9': wholeInfo('disk9', false),
  'diskutil info -plist disk10': wholeInfo('disk10', true),
  'diskutil info -plist /Volumes/Library Disk': volInfo('disk8s2', 'Library Disk', 'V-LIBRARY', 'disk8'),
  'diskutil info -plist /Volumes/Library Disk old': volInfo('disk9s2', 'Library Disk old', 'V-TWIN', 'disk9'),
  'diskutil info -plist V-TWIN': volInfo('disk9s2', 'Library Disk old', 'V-TWIN', 'disk9'),
  'diskutil apfs list -plist': APFS,
  'diskutil listFilesystems -plist': FILESYSTEMS,
  'tmutil destinationinfo -X': BACKUP,
};
const DEVS: Record<string, number> = { '/Volumes/Library Disk': 16777231, '/Volumes/Library Disk old': 16777232, '/Volumes/Spare SSD': 16777240 };
const ROOTS = ['/Volumes/Library Disk/CineHarbor'];

/** Every command the section may ask: each one only reads. */
const QUESTIONS = /^(df -kP|diskutil (list -plist( external physical)?|info -plist .+|apfs list -plist|listFilesystems -plist)|tmutil destinationinfo -X|launchctl print (gui\/\d+|system)\/app\.cineharbor\.core|ps -axo comm=|sysctl -n kern\.boottime|docker ps -a --format \{\{\.Names\}\} \{\{\.State\}\})$/;
type Result = { stdout: string; stderr: string; code: number };
function madeUpMac(over: Record<string, string | Result | Promise<Result>> = {}) {
  const asked: { key: string; limitMs: number }[] = [];
  let running = 0;
  let together = 0;
  return {
    asked,
    together: () => together,
    run: async (cmd: string, args: string[], limitMs: number): Promise<Result> => {
      const key = [cmd, ...args].join(' ');
      asked.push({ key, limitMs });
      together = Math.max(together, ++running);
      try {
        await new Promise((r) => setTimeout(r, 3));
        const a = over[key] ?? ANSWERS[key];
        if (a === undefined) return { stdout: '', stderr: `Could not find disk: ${args.at(-1)}`, code: 1 };
        return typeof a === 'string' ? { stdout: a, stderr: '', code: 0 } : await a;
      } finally {
        running--;
      }
    },
    dev: (p: string) => {
      if (!(p in DEVS)) throw Object.assign(new Error('no such folder'), { code: 'ENOENT' });
      return DEVS[p];
    },
    docker: () => 'docker',
  };
}

test('the report says what an erase would rest on: the library disk, a twin of it and an SSD, each with the keys the erase will read', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const mac = madeUpMac();
  const text = (await eraseRestsOnLines(ROOTS, mac)).join('\n');
  // 1. Every disk, with each partition's and APFS volume's name, id and mount point.
  for (const want of ['DeviceIdentifier: disk8s2', 'VolumeName: Library Disk', 'VolumeUUID: V-LIBRARY', 'DiskUUID: D-disk8s2', 'MountPoint: /Volumes/Library Disk', 'VolumeName: Library Disk old', 'VolumeUUID: V-TWIN', 'VolumeName: Spare SSD', 'VolumeUUID: V-SSD', 'Content: GUID_partition_scheme', 'Size: 4000787030016', 'APFSVolumes:']) assert.ok(text.includes(want), `missing ${want}\n${text}`);
  // 2. The whole disks of the external physical list.
  assert.match(text, /WholeDisks: disk8, disk9, disk10/);
  // 3. Each of those whole disks.
  assert.match(text, /diskutil info -plist disk8 \[limit 15 s, took \d+ ms\]: WholeDisk=true Internal=false RemovableMediaOrExternalDevice=true Ejectable=true VirtualOrPhysical=Physical BusProtocol=USB SolidState=false MediaName=Made Up Media disk8 TotalSize=4000787030016 Content=GUID_partition_scheme/);
  assert.match(text, /diskutil info -plist disk10 \[[^\]]*\]: .*SolidState=true/);
  // 4. The library root's own disk, asked by its mount point.
  assert.match(text, /diskutil info -plist \/Volumes\/Library Disk \[limit 15 s, took \d+ ms\]: VolumeUUID=V-LIBRARY DeviceIdentifier=disk8s2 ParentWholeDisk=disk8/);
  // 5. A disk that is not a library disk, asked by its mount point and then by its id.
  assert.match(text, /diskutil info -plist \/Volumes\/Library Disk old \[[^\]]*\]: VolumeUUID=V-TWIN DeviceIdentifier=disk9s2/);
  assert.match(text, /diskutil info -plist V-TWIN \[[^\]]*\]: DeviceIdentifier=disk9s2 \(the same device as by its mount point: yes\)/);
  // 6. The APFS containers.
  for (const want of ['ContainerReference: disk11', 'APFSContainerUUID: C-SSD', 'DeviceIdentifier: disk10s2', 'DiskUUID: D-STORE', 'APFSVolumeUUID: V-SSD', 'Name: Spare SSD', 'Roles: Data']) assert.ok(text.includes(want), `missing ${want}\n${text}`);
  // 7. The formats the Mac can make.
  assert.match(text, /diskutil listFilesystems -plist \[limit 10 s, took \d+ ms\]: Personality names: APFS, JHFS\+, ExFAT \(JHFS\+: yes, APFS: yes\)/);
  // 8. The backup disks: their kind and whether a mount point is said, never a name.
  assert.match(text, /tmutil destinationinfo -X \[limit 10 s, took \d+ ms\]: a property list, exit code 0, Destinations: 2/);
  assert.match(text, /\[0\] Kind=Local, MountPoint said: yes/);
  assert.match(text, /\[1\] Kind=Network, MountPoint said: no/);
  // 9. The device number and df's device of the library root and of each other disk.
  assert.match(text, /library root \/Volumes\/Library Disk\/CineHarbor: mount \/Volumes\/Library Disk, device number 16777231 \(took \d+ ms\), df's device \/dev\/disk8s2/);
  assert.match(text, /another disk: mount \/Volumes\/Library Disk old, device number 16777232 \(took \d+ ms\), df's device \/dev\/disk9s2/);
  assert.match(text, /another disk: mount \/Volumes\/Spare SSD, device number 16777240 \(took \d+ ms\), df's device \/dev\/disk11s1/);
  // One after another, never two of the Mac's commands at once, and each with a limit.
  assert.equal(mac.together(), 1);
  assert.ok(mac.asked.every((a) => a.limitMs > 0 && a.limitMs <= 20_000), JSON.stringify(mac.asked));
  // Nothing but questions: no command that changes a disk.
  for (const a of mac.asked) assert.match(a.key, QUESTIONS);
});

test('the section on what an erase would rest on prints, with each command, its limit and the milliseconds it took', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const lines = await eraseRestsOnLines(ROOTS, madeUpMac());
  const timed = lines.filter((l) => /^\s*(diskutil|tmutil|df) /.test(l));
  assert.ok(timed.length >= 11, lines.join('\n'));
  for (const l of timed) assert.match(l, /\[limit \d+(\.\d)? s, took \d+ ms\]/, l);
});

test('a command of the Mac that never answers costs the section one line with its limit, and the rest still prints', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  // The list of every disk hangs (a disk that spins up); a whole disk's answer fails.
  const mac = madeUpMac({ 'diskutil list -plist': new Promise<Result>(() => {}), 'diskutil info -plist disk9': { stdout: '', stderr: 'Could not find disk: disk9', code: 1 } });
  const t0 = Date.now();
  const lines = await eraseRestsOnLines(ROOTS, mac, 60_000, { list: 150, info: 15_000, other: 10_000 });
  assert.ok(Date.now() - t0 < 5000, 'waited past the limit');
  const text = lines.join('\n');
  assert.equal(lines.filter((l) => /no answer/.test(l)).length, 1, text);
  assert.match(text, /^\s*diskutil list -plist: no answer within its limit of 0\.2 s$/m);
  assert.match(text, /^\s*diskutil info -plist disk9 \[limit 15 s, took \d+ ms\]: failed, exit code 1: Could not find disk: disk9$/m);
  // The rest is there.
  for (const want of ['WholeDisks: disk8, disk9, disk10', 'diskutil info -plist disk8 [', 'VolumeUUID=V-LIBRARY', 'ContainerReference: disk11', 'Personality names:', 'Destinations: 2', 'device number 16777231']) assert.ok(text.includes(want), `missing ${want}\n${text}`);
});

test('when the whole section\'s time is up, each question left says it was not asked, and the lines gathered stay', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const mac = madeUpMac({ 'diskutil list -plist external physical': new Promise<Result>(() => {}) });
  const lines = await eraseRestsOnLines(ROOTS, mac, 300);
  const text = lines.join('\n');
  assert.ok(text.includes('VolumeUUID: V-LIBRARY'), text);
  // The hung command got only what was left of the section's time, and says so.
  assert.match(text, /diskutil list -plist external physical: no answer within its limit of 0\.[123] s/);
  assert.match(text, /diskutil apfs list -plist: not asked \(the section's 0\.3 s were up\)/);
  assert.match(text, /tmutil destinationinfo -X: not asked/);
  assert.ok(!mac.asked.some((a) => a.key.startsWith('tmutil')), 'asked after its time was up');
});

test('no line of the section holds a serial number, an owner\'s or a backup\'s name, a network address or a path in a home folder', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const text = (await eraseRestsOnLines(ROOTS, madeUpMac())).join('\n');
  assert.ok(text.includes('VolumeUUID: V-LIBRARY'), text);
  assert.ok(!/REGNAME-77Q|SER-0F1E2D|SER-9A8B7C|somebody|Somebody|Attic|192\.168|afp:|B-ID-1|IORegistry|Serial|Owner/.test(text), text);
  // A disk mounted inside a home folder is listed, without its path.
  assert.match(text, /VolumeName: Pictures\n\s+MountPoint: \(a path in a home folder: not printed\)/);
});

test('the section says the Mac\'s own words and exit code when its backup tool answers no property list', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const mac = madeUpMac({ 'tmutil destinationinfo -X': { stdout: '', stderr: 'tmutil: No destinations configured.\n', code: 1 } });
  const text = (await eraseRestsOnLines(ROOTS, mac)).join('\n');
  assert.match(text, /tmutil destinationinfo -X \[limit 10 s, took \d+ ms\]: not a property list, exit code 1, its words: tmutil: No destinations configured\./);
});

test('a library disk that is not mounted is said so, and the Mac is not asked about the empty folder in its place', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const mac = madeUpMac({ 'df -kP': DF.split('\n').filter((l) => !l.endsWith('/Volumes/Library Disk')).join('\n') });
  const text = (await eraseRestsOnLines(ROOTS, mac)).join('\n');
  assert.match(text, /library root \/Volumes\/Library Disk\/CineHarbor: its disk is not mounted now: not asked/);
  assert.ok(!mac.asked.some((a) => a.key === 'diskutil info -plist /Volumes/Library Disk'), JSON.stringify(mac.asked));
});

test('on a machine without the Mac\'s tools the section prints one plain line for each group, and nothing throws', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const asked: string[] = [];
  const lines = await eraseRestsOnLines(ROOTS, {
    run: async (cmd) => {
      asked.push(cmd);
      throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
    },
    dev: () => {
      throw Object.assign(new Error('no such folder'), { code: 'ENOENT' });
    },
  });
  const text = lines.join('\n');
  for (let g = 1; g <= 7; g++) assert.equal(lines.filter((l) => new RegExp(`^${g}\\. .*: diskutil is not on this machine$`).test(l)).length, 1, `group ${g}\n${text}`);
  assert.match(text, /^8\. .*: tmutil is not on this machine$/m);
  assert.match(text, /^9\. .*: df is not on this machine$/m);
  assert.equal(lines.filter((l) => /^\d/.test(l)).length, 10, text);
  // The tenth group: what it can say without a tool, and one plain line for each tool that is missing.
  assert.match(text, /^  a to d: diskutil is not on this machine$/m);
  assert.match(text, /launchctl print system\/app\.cineharbor\.core: launchctl is not on this machine$/m);
  assert.match(text, /a process named fsck…\) runs now: not known \(ps -axo comm=: ps is not on this machine\)$/m);
  assert.match(text, /^    sysctl -n kern\.boottime: sysctl is not on this machine$/m);
  assert.match(text, /^    docker ps -a --format \{\{\.Names\}\} \{\{\.State\}\}: docker is not on this machine$/m);
  // Each missing tool was looked for once (docker by the place this machine has it at, which is never printed).
  assert.deepEqual(asked.filter((c) => !c.includes('/')).sort(), ['df', 'diskutil', 'launchctl', 'ps', 'sysctl', 'tmutil']);
  assert.ok(asked.filter((c) => c.includes('/')).length <= 1 && !/ch-nodocker|\/docker/.test(text), text);
});

test('the whole report carries the section, after the Mac\'s lists of external disks', async () => {
  const { buildDiagnostics } = await import('../src/system/diagnostics.ts');
  const { openDb } = await import('../src/db.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const { SecretsStore } = await import('../src/secrets.ts');
  const { StateStore } = await import('../src/discovery/candidates.ts');
  const db = openDb(':memory:');
  // Every engine call fails at once: only the disks' sections matter here.
  const dead: object = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : dead), apply: () => Promise.reject(new Error('no engines in this test')) });
  const text = await buildDiagnostics({
    settings: new SettingsStore(db),
    secrets: new SecretsStore(db),
    state: new StateStore(db),
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }), engines: () => dead, bazarr: () => dead, vpnStatus: async () => { throw new Error('no VPN in this test'); } } as never,
    updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) } as never,
    organizer: { status: () => ({ phase: 'idle' }), items: () => [] } as never,
    appleTvs: async () => 'made-up Apple TV line',
    memoryPs: async () => '',
  });
  const titles = [...text.matchAll(/^==================== (.+) ====================$/gm)].map((m) => m[1]);
  const at = titles.indexOf('What an erase would rest on (questions only: nothing on any disk is changed)');
  assert.ok(at > 0, titles.join('\n'));
  assert.equal(titles[at - 1], 'External disks: diskutil apfs list -plist (reduced)');
  const body = text.split('==================== What an erase would rest on')[1].split('====================')[1];
  assert.match(body, /^1\. /m);
  assert.match(body, /^9\. /m);
  assert.ok(!/\(failed: /.test(body), body);
  db.close();
});

// ---------- The tenth group: what the erase still needs to see (the attack's M12), on the owner's Mac as its list answered ----------

async function ownerMac(over: Record<string, string | Result | Promise<Result>> = {}) {
  const own = await import('./ownerdisks.ts');
  const byId = (id: string, device: string) => plist(`<dict>${s('DeviceIdentifier', device)}${s('VolumeUUID', id)}${PRIVATE}</dict>`);
  const tree = (id: string, where: string) => plist(`<dict>${s('DeviceIdentifier', id)}${b('WholeDisk', true)}${n('DeviceBlockSize', id === 'disk6' ? 4096 : 512)}${s('DeviceTreePath', where)}${s('MediaName', 'Made Up Media')}${n('TotalSize', 24000000000000)}${PRIVATE}</dict>`);
  return madeUpMac({
    'df -kP': ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/disk3s1s1 488245288 10000 100000 10% /', '/dev/disk4s2 3906000000 50 50 50% /Volumes/Library Disk', '/dev/disk7s1 976000000 50 50 50% /Volumes/Spare SSD'].join('\n'),
    'diskutil list -plist': own.OWNER_LIST,
    'diskutil list -plist external physical': own.OWNER_EXTERNAL,
    // The two hard disks hang on one bridge; the SSD on a port of its own.
    'diskutil info -plist disk4': tree('disk4', 'IODeviceTree:/made-up/usb@1'),
    'diskutil info -plist disk5': tree('disk5', 'IODeviceTree:/made-up/usb@1'),
    'diskutil info -plist disk6': tree('disk6', 'IODeviceTree:/made-up/usb@2'),
    'diskutil info -plist /Volumes/Library Disk': volInfo('disk4s2', 'Library Disk', own.LIBRARY_ID, 'disk4'),
    'diskutil info -plist /Volumes/Spare SSD': volInfo('disk7s1', 'Spare SSD', own.SSD_ID, 'disk7'),
    [`diskutil info -plist ${own.LIBRARY_ID}`]: byId(own.LIBRARY_ID, 'disk4s2'),
    [`diskutil info -plist ${own.OLD_ID}`]: byId(own.OLD_ID, 'disk5s2'),
    [`diskutil info -plist ${own.SSD_ID}`]: byId(own.SSD_ID, 'disk7s1'),
    'diskutil info -plist EEEEEEEE-0000-4000-8000-EEEEEEEEEEEE': byId('EEEEEEEE-0000-4000-8000-EEEEEEEEEEEE', 'disk0s1'),
    'diskutil info -plist D-LIBRARY': byId(own.LIBRARY_ID, 'disk4s2'),
    'diskutil info -plist /Volumes': { stdout: '', stderr: 'Could not find disk: /Volumes', code: 1 },
    [`launchctl print gui/${process.getuid?.() ?? 0}/app.cineharbor.core`]: `gui/501/app.cineharbor.core = {\n\tpath = ${HOME_OF_SOMEBODY}/Library/LaunchAgents/app.cineharbor.core.plist\n}`,
    'launchctl print system/app.cineharbor.core': { stdout: '', stderr: 'Could not find service "app.cineharbor.core" in domain for system', code: 113 },
    'ps -axo comm=': ['/sbin/launchd', '/Applications/Plex Media Server.app/Contents/MacOS/Plex Media Server', '/Applications/Plex Media Server.app/Contents/MacOS/Plex Script Host', `${HOME_OF_SOMEBODY}/bin/something`, '/sbin/fsck_exfat'].join('\n'),
    'sysctl -n kern.boottime': '{ sec = 1794000000, usec = 123456 } Sat Nov  7 10:00:00 2026\n',
    'docker ps -a --format {{.Names}} {{.State}}': ['cineharbor-qbittorrent exited', 'cineharbor-sonarr running', 'cineharbor-gluetun exited', 'somebody-private-thing running', 'cineharbor-radarr exited extra words'].join('\n'),
    ...over,
  });
}
const tenth = (lines: string[]) => lines.slice(lines.indexOf('10. What an erase still needs to see:')).join('\n');

test('the report asks what the erase still needs to see: every volume of an outside disk by its id, mounted or not, the ids\' form, who CineHarbor is, the Mac\'s boot time, the engines\' containers and Plex', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const own = await import('./ownerdisks.ts');
  const mac = await ownerMac();
  const text = tenth(await eraseRestsOnLines(ROOTS, mac));
  assert.match(text, /The list of 1 as the Library disks card reads it: a whole list, 10 entries; which whole disks are external: said/);
  // a. The library disk's partition, the old disk (exFAT, not mounted) and the SSD's volume, each asked by its id.
  assert.match(text, new RegExp(`disk4s2 \\(Apple_HFS, mounted\\): name said, VolumeUUID said \\(36 characters, groups 8-4-4-4-12\\): diskutil info -plist ${own.LIBRARY_ID} \\[limit 15 s, took \\d+ ms\\]: DeviceIdentifier=disk4s2 \\(the same device as in the list: yes\\)`));
  assert.match(text, new RegExp(`disk5s2 \\(Microsoft Basic Data, not mounted\\): name said, VolumeUUID said \\(9 characters, groups 4-4\\): diskutil info -plist ${own.OLD_ID} \\[[^\\]]*\\]: DeviceIdentifier=disk5s2 \\(the same device as in the list: yes\\)`));
  assert.match(text, new RegExp(`disk7s1 \\([^)]*, mounted\\): .*diskutil info -plist ${own.SSD_ID} .*the same device as in the list: yes`));
  // The helper partitions bear one id: asked once, the answer is another device, and the entries that share it are counted.
  assert.match(text, /disk4s1 \(EFI, not mounted\): .*DeviceIdentifier=disk0s1 \(the same device as in the list: no; 3 entries of the list bear this id\)/);
  assert.match(text, /disk5s1 \(EFI, not mounted\): .*: the same id as an entry above, asked there/);
  assert.equal(mac.asked.filter((a) => a.key === 'diskutil info -plist EEEEEEEE-0000-4000-8000-EEEEEEEEEEEE').length, 1);
  // A store of an APFS disk says no volume id.
  assert.match(text, /disk6s2 \(Apple_APFS, not mounted\): name not said, VolumeUUID not said: not asked by one/);
  // b. By a partition's id.
  assert.match(text, /disk4s2 \(DiskUUID: 9 characters, groups 1-7\): diskutil info -plist D-LIBRARY \[[^\]]*\]: DeviceIdentifier=disk4s2 \(the same device as in the list: yes\)/);
  // c. The ids borne twice, by their form and the kind of their entries only.
  assert.match(text, /an id of 36 characters, groups 8-4-4-4-12: 3 entries, Content: EFI, EFI, EFI/);
  // d. A plain folder.
  assert.match(text, /diskutil info -plist \/Volumes \[[^\]]*\]: no disk, exit code 1: Could not find disk: \/Volumes/);
  // e. Who CineHarbor is.
  assert.match(text, /root: (yes|no); started by the Mac's launcher \(its parent is process 1\): (yes|no)/);
  assert.match(text, /a job of the logged-in user: launchctl print gui\/\d+\/app\.cineharbor\.core \[[^\]]*\]: yes/);
  assert.match(text, /a job of the Mac itself: launchctl print system\/app\.cineharbor\.core \[[^\]]*\]: no \(exit code 113\)/);
  assert.match(text, /may CineHarbor ask the backup tool \(8\): yes/);
  assert.match(text, /whether an erase needs a permission of the Mac cannot be asked without erasing: not asked/);
  // f. The times, and a check of a disk.
  assert.match(text, /\d+ answers, \d+ ms in all, the slowest \d+ ms \(the erase's look has 90 s in all, its last check 4 minutes\)/);
  assert.match(text, /a check of a disk by the Mac \(a process named fsck…\) runs now: yes \(ps -axo comm= \[limit 10 s, took \d+ ms\]\)$/m);
  // g. The two hard disks on one bridge, said by their ids only.
  assert.match(text, /g\. .*\n\s+disk4 and disk5$/m);
  // h. df's device and the folder's name beside the list's.
  assert.match(text, /disk4s2: df's device \/dev\/disk4s2 \(the same: yes\); name in the list "Library Disk", folder "Library Disk" \(the same: yes\)/);
  assert.match(text, /disk7s1: df's device \/dev\/disk7s1 \(the same: yes\); name in the list "Spare SSD", folder "Spare SSD" \(the same: yes\)/);
  // i. The boot time: the number only.
  assert.match(text, /sysctl -n kern\.boottime \[limit 10 s, took \d+ ms\]: sec = 1794000000$/m);
  // j. The engines' containers: names and states, and nothing that is not one of them.
  assert.match(text, /docker ps -a --format \{\{\.Names\}\} \{\{\.State\}\} \[[^\]]*\]: cineharbor-qbittorrent exited, cineharbor-sonarr running, cineharbor-gluetun exited$/m);
  // k. Plex.
  assert.match(text, /k\. A process named "Plex Media Server" runs:\n\s+yes \(ps -axo comm= \[limit 10 s, took \d+ ms\]\)$/m);
  assert.match(text, /l\. Only the first erase can show the rest/);
  // The block size of each whole disk is on its own line (3).
  // One after another, each with a limit, and nothing but questions.
  assert.equal(mac.together(), 1);
  assert.ok(mac.asked.every((a) => a.limitMs > 0 && a.limitMs <= 20_000));
  for (const a of mac.asked) assert.match(a.key, QUESTIONS);
});

test('each whole disk\'s line says its block size', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const text = (await eraseRestsOnLines(ROOTS, await ownerMac())).join('\n');
  assert.match(text, /diskutil info -plist disk4 \[[^\]]*\]: .*DeviceBlockSize=512$/m);
  assert.match(text, /diskutil info -plist disk6 \[[^\]]*\]: .*DeviceBlockSize=4096$/m);
});

test('the tenth group prints no serial number, no path in a home folder, no value of where a disk hangs, nothing of another program\'s containers and no date words', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const text = (await eraseRestsOnLines(ROOTS, await ownerMac())).join('\n');
  assert.ok(text.includes('10. What an erase still needs to see:'), text);
  assert.ok(!/REGNAME-77Q|SER-0F1E2D|SER-9A8B7C|somebody|Somebody|IORegistry|Serial|Owner|IODeviceTree|made-up|usec|Sat Nov|LaunchAgents|private-thing|extra words|Script Host|launchd$/m.test(text), text);
});

test('a question of the tenth group that never answers costs one line with its limit; a list the Mac cut is said as no list, and what could be read of it is still asked about', async () => {
  const { eraseRestsOnLines } = await import('../src/system/diagnostics.ts');
  const own = await import('./ownerdisks.ts');
  // The old disk, asleep, does not answer by its id; docker hangs.
  const mac = await ownerMac({ [`diskutil info -plist ${own.OLD_ID}`]: new Promise<Result>(() => {}), 'docker ps -a --format {{.Names}} {{.State}}': new Promise<Result>(() => {}) });
  const t0 = Date.now();
  const text = tenth(await eraseRestsOnLines(ROOTS, mac, 60_000, { list: 20_000, info: 150, other: 150 }));
  assert.ok(Date.now() - t0 < 5000, 'waited past the limits');
  assert.match(text, new RegExp(`disk5s2 \\(Microsoft Basic Data, not mounted\\): .*: diskutil info -plist ${own.OLD_ID}: no answer within its limit of 0\\.2 s$`, 'm'));
  assert.match(text, /^\s+docker ps -a --format \{\{\.Names\}\} \{\{\.State\}\}: no answer within its limit of 0\.2 s$/m);
  assert.equal(text.split('\n').filter((l) => /no answer/.test(l)).length, 2, text);
  for (const want of ['disk7s1 (', 'sec = 1794000000', 'k. A process named "Plex Media Server" runs:']) assert.ok(text.includes(want), `missing ${want}\n${text}`);
  // The Mac names a whole disk it gives no entry for.
  const cut = await ownerMac({ 'diskutil list -plist': own.ownerList({ wholeDisks: ['disk9'] }) });
  const cutText = tenth(await eraseRestsOnLines(ROOTS, cut));
  assert.match(cutText, /as the Library disks card reads it: no list \(named with no entry: disk9\); 10 entries could be read/);
  assert.match(cutText, /disk5s2 \(Microsoft Basic Data, not mounted\)/);
  // No answer about docker's program, the processes or the boot time in a form that is not the Mac's: said, never guessed.
  const odd = await ownerMac({ 'sysctl -n kern.boottime': 'unknown oid', 'ps -axo comm=': { stdout: '', stderr: 'ps: not allowed', code: 1 }, 'docker ps -a --format {{.Names}} {{.State}}': { stdout: '', stderr: `Cannot connect to the Docker daemon at unix://${HOME_OF_SOMEBODY}/.orbstack/run/docker.sock`, code: 1 } });
  const oddText = tenth(await eraseRestsOnLines(ROOTS, odd));
  assert.match(oddText, /sysctl -n kern\.boottime \[[^\]]*\]: not in the form "sec = <number>"$/m);
  assert.match(oddText, /k\. A process named "Plex Media Server" runs:\n\s+not known \(exit code 1\)$/m);
  assert.match(oddText, /docker ps -a [^\[]*\[[^\]]*\]: failed, exit code 1$/m);
  assert.ok(!oddText.includes('somebody'), oddText);
});
