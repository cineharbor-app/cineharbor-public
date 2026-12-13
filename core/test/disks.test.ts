import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDf, parseMount, suggestLibraryDisk } from '../src/system/disks.ts';

// Shape of `df -kP` on a Mac with three external disks.
const DF = `Filesystem     1024-blocks       Used   Available Capacity  Mounted on
/dev/disk3s1s1  1953125000   12000000  1750000000     1%    /
devfs                  208        208           0   100%    /dev
/dev/disk3s6    1953125000    2000000  1750000000     1%    /System/Volumes/VM
/dev/disk3s5    1953125000  170000000  1750000000     9%    /System/Volumes/Data
map auto_home            0          0           0   100%    /System/Volumes/Data/home
/dev/disk6s1    1953125000     100000  1953025000     1%    /Volumes/Disk A
/dev/disk7s1    3906250000     100000  3906150000     1%    /Volumes/Disk B
/dev/disk8s1   23437500000 9375000000 14062500000    40%    /Volumes/Media
`;

test('parseDf keeps root and external volumes, handles spaces in names', () => {
  const disks = parseDf(DF);
  assert.deepEqual(
    disks.map((d) => d.mountPoint),
    ['/', '/Volumes/Disk A', '/Volumes/Disk B', '/Volumes/Media'],
  );
  const media = disks.find((d) => d.name === 'Media')!;
  assert.equal(media.external, true);
  assert.equal(media.availableBytes, 14062500000 * 1024);
});

test('suggestLibraryDisk picks the external disk with most free space', () => {
  assert.equal(suggestLibraryDisk(parseDf(DF))?.name, 'Media');
});

test('suggestLibraryDisk falls back to internal disk when nothing external', () => {
  const internalOnly = DF.split('\n').filter((l) => !l.includes('/Volumes/')).join('\n');
  assert.equal(suggestLibraryDisk(parseDf(internalOnly))?.mountPoint, '/');
});

test('read-only NTFS disk is flagged and never suggested', () => {
  const mounts = parseMount(
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n/dev/disk8s1 on /Volumes/Media (ntfs, local, read-only, noowners)\n/dev/disk7s1 on /Volumes/Disk B (exfat, local, nodev, nosuid, noowners)',
  );
  const disks = parseDf(DF, mounts);
  const media = disks.find((d) => d.name === 'Media')!;
  assert.equal(media.fsType, 'ntfs');
  assert.equal(media.readOnly, true);
  assert.equal(suggestLibraryDisk(disks)?.name, 'Disk B');
  assert.equal(disks.find((d) => d.mountPoint === '/')!.readOnly, false);
});

test('hardlink support detection on a normal filesystem', async () => {
  const { hardlinksWork } = await import('../src/system/hardlinks.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-link-'));
  assert.equal(await hardlinksWork(dir), true);
  assert.deepEqual(fs.readdirSync(dir), [], 'test files cleaned up');
  assert.equal(await hardlinksWork(path.join(dir, 'missing')), false);
});

test('a hardlink look whose write macOS holds (a permission window on the screen) does not hold Core: it answers "could not tell" at its limit (13 Dec 2026)', async (t) => {
  const { hardlinksWork } = await import('../src/system/hardlinks.ts');
  const fs = await import('node:fs');
  const real = fs.promises.writeFile;
  fs.promises.writeFile = (() => new Promise(() => {})) as never;
  t.after(() => (fs.promises.writeFile = real));
  let ticked = false;
  const timer = setTimeout(() => (ticked = true), 20);
  const started = Date.now();
  assert.equal(await hardlinksWork('/somewhere', 150), null);
  assert.ok(ticked, "Core's own thread went on meanwhile");
  assert.ok(Date.now() - started < 2000);
  clearTimeout(timer);
});

test('host VPN detection reads connected VPN services only', async () => {
  const { parseNcList } = await import('../src/system/hostvpn.ts');
  const off = 'Available network connection services in the current set (*=enabled):\n* (Disconnected)   1A2B VPN (com.nordvpn.macos) "NordVPN NordLynx" [VPN/com.nordvpn.macos]';
  const on = off.replace('(Disconnected)', '(Connected)   ');
  assert.equal(parseNcList(off), false);
  assert.equal(parseNcList(on), true);
  assert.equal(parseNcList('Available network connection services in the current set (*=enabled):\n'), false);
});
