import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A stand-in docker that answers at once and writes down every command it was given.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-extradisk-'));
const calls = path.join(tmp, 'docker-calls.txt');
fs.writeFileSync(path.join(tmp, 'docker'), `#!/bin/sh\necho "$*" >> '${calls}'\necho ok\n`, { mode: 0o755 });
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');

test('another library disk that came back as "<name> 1" is found by its own folders, never in the place of the main disk or a copy\'s target', async (t) => {
  const { renamedLibraryDisk } = await import('../src/system/disks.ts');
  let there = new Set<string>();
  t.mock.method(fs, 'existsSync', (p: string) => there.has(p));
  const root = '/Volumes/Fast SSD/CineHarbor';
  // It has only its TV folder (an extra disk has no downloads folder): found.
  there = new Set(['/Volumes/Fast SSD 1/CineHarbor/TV']);
  assert.equal(renamedLibraryDisk(root, ['/', '/Volumes/Fast SSD 1'], [], true), '/Volumes/Fast SSD 1');
  // Two disks that could be it: neither.
  there = new Set(['/Volumes/Fast SSD 1/CineHarbor/Movies', '/Volumes/Fast SSD 2/CineHarbor/Movies']);
  assert.equal(renamedLibraryDisk(root, ['/Volumes/Fast SSD 1', '/Volumes/Fast SSD 2'], [], true), null);
  // A disk known to be another one (the main disk, a library copy's target): never.
  assert.equal(renamedLibraryDisk(root, ['/Volumes/Fast SSD 2'], ['/Volumes/Fast SSD 2'], true), null);
  // The main disk keeps its own rule: the downloads folder and the movies, both.
  there = new Set(['/Volumes/Library 1/CineHarbor/Movies']);
  assert.equal(renamedLibraryDisk('/Volumes/Library/CineHarbor', ['/Volumes/Library 1']), null);
  there.add('/Volumes/Library 1/CineHarbor/.downloads');
  assert.equal(renamedLibraryDisk('/Volumes/Library/CineHarbor', ['/Volumes/Library 1']), '/Volumes/Library 1');
});

test('the engines\' start gives a missing extra library disk its name back, and stops the engines while it is still away', async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const { COMPOSE_FILE, STACK_DIR } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.writeFileSync(COMPOSE_FILE, JSON.stringify({ services: { qbittorrent: {}, sonarr: {}, cloudflared: {} } }));
  // The main library is on a path that counts as mounted on any machine; the extra disk is away.
  const main = path.join(tmp, 'library');
  const settings = { get: () => ({ setupComplete: true, libraryRoot: main, libraryDisks: [{ slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' }], vpn: { provider: 'none' } }) };
  const sm = new StackManager(settings as never, { get: () => ({}), set: () => {} } as never) as unknown as {
    restoreDiskName: (root: string, extra?: boolean) => Promise<void>;
    applyAndWait: () => Promise<void>;
  };
  const renamed: string[] = [];
  sm.restoreDiskName = async (root, extra) => void renamed.push(`${root}${extra ? ' (extra)' : ''}`);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_missing: Fast SSD/);
  assert.deepEqual(renamed, ['/Volumes/Fast SSD/CineHarbor (extra)'], 'only the missing disk, as an extra one');
  // Still away after that: the engines are stopped (the tunnel is left running), whatever the phase was.
  const docker = fs.readFileSync(calls, 'utf8').split('\n').filter((l) => / stop/.test(l));
  assert.equal(docker.length, 1);
  assert.match(docker[0], /stop qbittorrent sonarr$/);
});

test('giving the library disks their names back does what the engines\' start did: the main disk, then each missing extra disk, and answers those still under another name', async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const here = path.join(tmp, 'library'); // a path that counts as mounted on any machine
  const settings = {
    get: () => ({
      libraryRoot: '/Volumes/Library/CineHarbor',
      libraryDisks: [
        { slug: 'a', name: 'A', root: '/Volumes/A/CineHarbor' },
        { slug: 'b', name: 'B', root: here },
        { slug: 'c', name: 'C', root: '/Volumes/C/CineHarbor' },
        { slug: 'd', name: 'D', root: '/Volumes/D/CineHarbor' },
      ],
    }),
  };
  const sm = new StackManager(settings as never, { get: () => ({}), set: () => {} } as never) as unknown as {
    restoreDiskName: (root: string, extra?: boolean) => Promise<string | null>;
    restoreDiskNames: () => Promise<{ root: string; name: string }[]>;
  };
  const tried: string[] = [];
  sm.restoreDiskName = async (root, extra) => {
    tried.push(`${root}${extra ? ' (extra)' : ''}`);
    if (root === '/Volumes/A/CineHarbor') return '/Volumes/A 1';
    if (root === '/Volumes/C/CineHarbor') throw new Error('diskutil failed');
    return null;
  };
  // A Mac command that fails is not passed on: the others are still tried.
  assert.deepEqual(await sm.restoreDiskNames(), [{ root: '/Volumes/A/CineHarbor', name: 'A 1' }]);
  assert.deepEqual(tried, ['/Volumes/Library/CineHarbor', '/Volumes/A/CineHarbor (extra)', '/Volumes/C/CineHarbor (extra)', '/Volumes/D/CineHarbor (extra)']);
});

test('two tries at the same moment to give the library disks their names back rename once', async () => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: '/Volumes/Library/CineHarbor', libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}), set: () => {} } as never) as unknown as {
    restoreDiskName: (root: string, extra?: boolean) => Promise<string | null>;
    restoreDiskNames: () => Promise<{ root: string; name: string }[]>;
  };
  let n = 0;
  let done!: () => void;
  sm.restoreDiskName = async () => {
    n++;
    await new Promise<void>((r) => (done = r));
    return '/Volumes/Library 1';
  };
  const both = Promise.all([sm.restoreDiskNames(), sm.restoreDiskNames()]);
  await new Promise((r) => setImmediate(r));
  done();
  const [a, b] = await both;
  assert.equal(n, 1);
  assert.deepEqual(a, [{ root: '/Volumes/Library/CineHarbor', name: 'Library 1' }]);
  assert.deepEqual(b, a);
  // Once it is over, the next try is a new one.
  const again = sm.restoreDiskNames();
  await new Promise((r) => setImmediate(r));
  done();
  await again;
  assert.equal(n, 2);
});

test('a rename-back that has hung for minutes (a Mac command that never returns) is not joined: the next try is a new one', async (t) => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: '/Volumes/Library/CineHarbor', libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}), set: () => {} } as never) as unknown as {
    restoreDiskName: (root: string, extra?: boolean) => Promise<string | null>;
    restoreDiskNames: () => Promise<{ root: string; name: string }[]>;
  };
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let n = 0;
  sm.restoreDiskName = async () => {
    n++;
    if (n === 1) await new Promise(() => {}); // hangs
    return null;
  };
  void sm.restoreDiskNames();
  await new Promise((r) => setImmediate(r));
  now += 60_000;
  void sm.restoreDiskNames(); // a minute later: still joined
  await new Promise((r) => setImmediate(r));
  assert.equal(n, 1);
  now += 3 * 60_000;
  assert.deepEqual(await sm.restoreDiskNames(), []);
  assert.equal(n, 2);
});
