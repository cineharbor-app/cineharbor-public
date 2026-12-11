import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AWAKE_KEY, KeepAwake, awakeLine, ddRead, type AwakeRecord } from '../src/system/keepawake.ts';

function store() {
  const mem = new Map<string, unknown>();
  return { get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

const dd = fs.existsSync('/bin/dd') ? '/bin/dd' : '/usr/bin/dd';

test('a timed read that never returns holds no file thread of Core and blocks the next read only on that disk (real: dd on a temp file)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-awake-'));
  // A disk whose read never returns: dd waits for ever on a pipe nobody writes (as on a stalled disk).
  const stuck = path.join(dir, 'stuck.fifo');
  execFileSync('mkfifo', [stuck]);
  const good = path.join(dir, 'film.mkv');
  fs.writeFileSync(good, Buffer.alloc(64 * 4096, 1));
  const s = store();
  const awake = new KeepAwake({
    state: s,
    disks: () => [
      { slug: 'hung-disk', root: dir },
      { slug: 'oak-tree', root: dir },
    ],
    files: async (slug) => (slug === 'hung-disk' ? [{ path: stuck, size: 1e9 }] : [{ path: good, size: 64 * 4096 }]),
    read: (f, skip, limit) => ddRead(f, skip, limit, dd),
    limitMs: 1500,
    log: () => {},
  });
  const first = awake.round();
  // The other disk's read ends while the hung one waits, and Core's own file calls are free meanwhile.
  await first[1];
  assert.equal(s.get<AwakeRecord>(AWAKE_KEY)!['oak-tree'].outcome, 'read');
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 8 }, () => fs.promises.readFile(good)));
  assert.ok(Date.now() - t0 < 1000, 'file calls of Core are not held by the hung read');
  // A second round while the hung read runs: skipped on that disk only (never queued), made on the other.
  const second = awake.round();
  await second[1];
  await second[0];
  assert.equal(s.get<AwakeRecord>(AWAKE_KEY)!['hung-disk'], undefined, 'still running, nothing noted yet');
  await first[0];
  const hung = s.get<AwakeRecord>(AWAKE_KEY)!['hung-disk'];
  assert.equal(hung.outcome, 'cut');
  assert.ok(hung.ms >= 1400, String(hung.ms));
  assert.match(awakeLine(s.get(AWAKE_KEY), (x) => x, Date.now())!.broken.join(), /the keep-awake read on hung-disk took over \d+ s/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no timed read is made on a disk that is not mounted', async () => {
  const s = store();
  const reads: string[] = [];
  const awake = new KeepAwake({
    state: s,
    disks: () => [{ slug: 'gone-disk', root: '/Volumes/Gone Disk/CineHarbor' }],
    files: async () => [{ path: '/Volumes/Gone Disk/CineHarbor/Movies/A/a.mkv', size: 1e9 }],
    read: async (f) => void reads.push(f),
    log: () => {},
  });
  await Promise.all(awake.round());
  assert.equal(reads.length, 0);
  assert.equal(s.get<AwakeRecord>(AWAKE_KEY)!['gone-disk'].outcome, 'not mounted');
  // A disk with no title is not read at all (nothing noted).
  const s2 = store();
  const none = new KeepAwake({ state: s2, disks: () => [{ slug: 'empty', root: os.tmpdir() }], files: async () => [] as { path: string; size: number }[], read: async (f) => void reads.push(f), log: () => {} });
  await Promise.all(none.round());
  assert.equal(reads.length, 0);
  assert.equal(s2.get(AWAKE_KEY), null);
});

test("Core never changes the Mac's power settings", () => {
  const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  for (const f of ['system/keepawake.ts', 'server.ts']) assert.doesNotMatch(src(f), /pmset|systemsetup|caffeinate/, f);
});

test('no keep-awake read of a disk whose downloads are off, nor while the stage is off or stopped by the kill switch', async () => {
  const { keptAwake } = await import('../src/system/keepawake.ts');
  const disks = [
    { slug: 'empty-1', root: '/Volumes/Empty 1/CineHarbor' },
    { slug: 'birch', root: '/Volumes/Birch/CineHarbor', downloads: 'on' as const },
    { slug: 'fast', root: '/Volumes/Fast/CineHarbor', downloads: 'on' as const },
    { slug: 'elm', root: '/Volumes/Elm/CineHarbor', downloads: 'draining' as const },
  ];
  const hard = (root: string) => !root.includes('Fast');
  // Day one: three empty hard disks, downloads off everywhere: nothing read.
  assert.deepEqual(keptAwake(disks.slice(0, 1), true, hard), []);
  assert.deepEqual(keptAwake(disks, true, hard).map((d) => d.slug), ['birch', 'elm']);
  assert.deepEqual(keptAwake(disks, false, hard), [], 'the stage off or the kill switch on');
});
