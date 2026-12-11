import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Disk } from '../src/system/disks.ts';
import { firstCopyOk, rsyncArgs, sourceDisk, targetProblem } from '../src/system/migrate.ts';

const disk = (p: Partial<Disk>): Disk => ({
  device: '/dev/disk9s1', mountPoint: '/Volumes/X', name: 'X', sizeBytes: 10e12, usedBytes: 0, availableBytes: 10e12, external: true,
  libraryRoot: '/Volumes/X/CineHarbor', fsType: 'hfs', readOnly: false, ...p,
});

test('sourceDisk finds the disk holding the library', () => {
  const library = disk({ mountPoint: '/Volumes/Library', name: 'Library', fsType: 'exfat' });
  const other = disk({ mountPoint: '/Volumes/My', name: 'My' });
  assert.equal(sourceDisk([other, library], '/Volumes/Library/CineHarbor'), library);
  assert.equal(sourceDisk([library], '/Users/Shared/CineHarbor'), null);
});

test('targetProblem: Mac format, empty, big enough, hardlinks', () => {
  const src = disk({ usedBytes: 5e12, fsType: 'exfat' });
  assert.equal(targetProblem(disk({ fsType: 'exfat' }), src, [], false), 'not_mac_format');
  assert.equal(targetProblem(disk({}), src, ['Movies'], true), 'not_empty');
  assert.equal(targetProblem(disk({ availableBytes: 5e12 }), src, [], true), 'too_small');
  assert.equal(targetProblem(disk({ fsType: 'apfs' }), src, [], true), null);
});

test('rsyncArgs copies the contents, never deletes unless asked, skips Mac metadata', () => {
  const a = rsyncArgs('/Volumes/Library', '/Volumes/New', false);
  assert.equal(a.includes('--delete'), false);
  assert.deepEqual(a.slice(-2), ['/Volumes/Library/', '/Volumes/New/']);
  assert.ok(a.includes('._*'));
  assert.ok(rsyncArgs('/a', '/b', true).includes('--delete'));
});

test('rsync: -H only when the source disk has hardlinks; the first copy tolerates a running system', () => {
  assert.ok(!rsyncArgs('/Volumes/A', '/Volumes/B', false).includes('-H'));
  assert.ok(rsyncArgs('/Volumes/A', '/Volumes/B', true, true).includes('-H'));
  assert.ok(rsyncArgs('/Volumes/A', '/Volumes/B', true).includes('--delete'));
  assert.ok(firstCopyOk(0, 0, 100));
  assert.ok(firstCopyOk(24, 96, 100)); // files vanished while copying, nearly everything arrived
  assert.ok(!firstCopyOk(24, 10, 100)); // …but a copy cut short at 10% is not done, whatever the code
  assert.ok(firstCopyOk(1, 97, 100)); // openrsync's own error code, nearly all copied
  assert.ok(!firstCopyOk(1, 50, 100));
  assert.ok(!firstCopyOk(null, 100, 100)); // killed = cancelled
});

test('after a switch: the engines start first, then downloads resume (they used to stay paused for good)', async () => {
  const { LibraryMigration } = await import('../src/system/migrate.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const order: string[] = [];
  let up = false;
  const qbit = {
    setPreferences: async () => {
      if (!up) throw new Error('ECONNREFUSED');
      order.push('qbit:prefs');
    },
    torrents: async () => [{ hash: 'a', state: 'stoppedDL', progress: 0.5 }],
    startTorrents: async () => void order.push('qbit:start'),
  };
  const stack = {
    release: async () => {
      order.push('release');
      up = true;
    },
    apply: () => order.push('apply'),
    engines: () => ({ qbit }),
  };
  state.set('downloads.paused', { at: 'x', hashes: ['a'] });
  state.set('migrate', { phase: 'done', engineHold: true, pausedDownloads: true, plexStopped: false });
  const m = new LibraryMigration(state as never, { get: () => ({}) } as never, stack as never, () => null, () => {});
  await (m as unknown as { comeBack: () => Promise<void> }).comeBack();
  assert.deepEqual(order, ['release', 'qbit:prefs', 'qbit:start']);
  assert.equal(state.get('downloads.paused'), null);
  assert.equal((state.get('migrate') as { engineHold: boolean }).engineHold, false);
});
