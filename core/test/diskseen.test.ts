import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seen-')) + '/data';

const { seeDisksInside, seenArgv, seenSinceStart, seenBroken, seenWords, runSeenAlert, SEEN_KEY, SEEN_RETRY_MS } = await import('../src/stack/diskseen.ts');
const { registerLibraryDisks, startHoldOf } = await import('../src/notify/imports.ts');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ch-seen-disk-'));

test('a disk back is checked from inside qBittorrent before any of its torrents starts', async () => {
  const root = tmp();
  const main = tmp();
  registerLibraryDisks(() => [{ slug: 'blue-box', root, downloads: 'on' }] as never);
  const asked: string[][] = [];
  let recreated = 0;
  // The container's view is stale at first (the disk came back after it started), and right once made again.
  const docker = async (args: string[]) => {
    asked.push(args);
    const file = args.at(-1)!.replace('/disks/blue-box', root);
    if (!recreated || !fs.existsSync(file)) throw new Error('exit 1');
    return '';
  };
  const { ok, record } = await seeDisksInside([{ slug: 'blue-box', root }], 'start', { docker, recreate: async () => void recreated++, log: () => {}, nonce: () => 'n1' });
  assert.equal(ok, true);
  assert.equal(recreated, 1);
  assert.deepEqual(record.disks, { 'blue-box': 'recreated first' });
  assert.deepEqual(asked[0], seenArgv('blue-box', 'n1'));
  assert.deepEqual(asked[0], ['exec', 'cineharbor-qbittorrent', 'test', '-e', '/disks/blue-box/.cineharbor/mount-n1']);
  // The file Core wrote for the look is gone again.
  assert.deepEqual(fs.readdirSync(path.join(root, '.cineharbor')), []);
  // Until the look said "seen", the start gate holds every torrent of that disk; Main's are not held by it.
  const notYet = { at: 1, by: 'start' as const, disks: { 'blue-box': 'not seen' as const } };
  assert.equal(startHoldOf('/disks/blue-box/.disk-downloads/x', main, () => true, (d) => seenSinceStart(notYet, d)), 'disk-away');
  assert.equal(startHoldOf('/data/.downloads/x', main, () => true, (d) => seenSinceStart(notYet, d)), null);
  assert.equal(startHoldOf('/disks/blue-box/.disk-downloads/x', main, () => true, (d) => seenSinceStart(record, d)), null);
  // A disk not there on the Mac is never written to: no folder made in its place.
  const gone = path.join(tmp(), 'gone');
  const away = await seeDisksInside([{ slug: 'blue-box', root: gone }], 'start', { docker, recreate: async () => {}, log: () => {}, mounted: () => false });
  assert.deepEqual(away.record.disks, { 'blue-box': 'disk away' });
  assert.equal(fs.existsSync(gone), false);
  registerLibraryDisks(() => []);
});

type SM = {
  phase: string;
  state: { get<T>(k: string): T | null; set(k: string, v: unknown): void };
  placementOn: () => boolean;
  restartService: (name: string) => Promise<void>;
  lookAgainNotSeen: (now?: number) => Promise<void>;
  holds: () => string[];
  dockerCmd: (args: string[]) => Promise<string>;
};

test('a disk not seen from inside stops nothing: only its torrents wait, it is marked, the owner is told once, and it is looked at again every 30 minutes', async () => {
  const root = tmp();
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: tmp(), language: 'en', setupComplete: true, libraryDisks: [{ slug: 'blue-box', name: 'Blue Box', root, downloads: 'on', parked: null }] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as unknown as SM;
  (sm as unknown as { setHolds: (h: string[]) => void }).setHolds([]);
  const store = new Map<string, unknown>();
  sm.state = { get: <T>(k: string) => (store.get(k) as T) ?? null, set: (k, v) => void store.set(k, v) };
  sm.placementOn = () => true;
  sm.phase = 'ready';
  let stopped = 0;
  (sm as unknown as { stopContainers: () => Promise<void> }).stopContainers = async () => void stopped++;
  const calls: string[] = [];
  let seen = false;
  sm.dockerCmd = async (args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'exec' && !seen) throw new Error('exit 1'); // not seen, also once made again
    return '';
  };
  await sm.restartService('qbittorrent');
  assert.equal(calls.filter((c) => c === 'compose -f').length, 1, 'made again once, no more');
  assert.deepEqual(sm.holds(), [], 'no engine held');
  assert.equal(stopped, 0, 'nothing stopped: Main seeds on');
  const rec = store.get(SEEN_KEY) as { at: number; disks: Record<string, string> };
  assert.equal(rec.disks['blue-box'], 'not seen');
  // Only that disk's torrents wait at the start gate; Main's start.
  registerLibraryDisks(() => [{ slug: 'blue-box', root, downloads: 'on' }] as never);
  assert.equal(startHoldOf('/disks/blue-box/.disk-downloads/x', tmp(), () => true, (d) => seenSinceStart(rec as never, d)), 'disk-away');
  assert.equal(startHoldOf('/data/.downloads/x', tmp(), () => true, (d) => seenSinceStart(rec as never, d)), null);
  registerLibraryDisks(() => []);
  assert.deepEqual(seenBroken(rec as never, (s) => s), ['blue-box is not seen from inside the download program']);
  // The owner is told once, in plain words, with the disk's name.
  const told: string[] = [];
  const alert = { state: sm.state, settings: settings as never };
  runSeenAlert(alert, (t) => told.push(t), () => true, rec.at + 1);
  runSeenAlert(alert, (t) => told.push(t), () => true, rec.at + 120_000);
  assert.equal(told.length, 1);
  assert.match(told[0], /Blue Box/);
  assert.doesNotMatch(told[0], /qBittorrent|not seen|disk_/);
  // Not before 30 minutes; then one more look, with nothing made again and nothing stopped.
  const before = calls.length;
  await sm.lookAgainNotSeen(rec.at + 60_000);
  assert.equal(calls.length, before);
  seen = true;
  await sm.lookAgainNotSeen(rec.at + SEEN_RETRY_MS + 1);
  assert.deepEqual(calls.slice(before), ['exec cineharbor-qbittorrent']);
  assert.equal((store.get(SEEN_KEY) as { disks: Record<string, string> }).disks['blue-box'], 'seen');
  assert.equal(stopped, 0);
  // Seen again: the owner is told it is back (once).
  runSeenAlert(alert, (t) => told.push(t), () => true, Date.now());
  assert.equal(told.length, 2);
});

test('a mounted disk whose marker cannot be written (full, read-only) is "not seen" with its reason, never "away": the start goes on', async () => {
  const root = tmp();
  // Any write failure on a disk that IS mounted: here `.cineharbor` is a file, so the marker cannot be written, as
  // ENOSPC or EROFS would on the Mac.
  fs.writeFileSync(path.join(root, '.cineharbor'), 'x');
  let execs = 0;
  const { ok, record } = await seeDisksInside([{ slug: 'big-1', root }], 'start', { docker: async () => void execs++, recreate: async () => {}, log: () => {}, mounted: () => true });
  assert.equal(ok, false);
  assert.deepEqual(record.disks, { 'big-1': 'not seen' });
  assert.match(record.why?.['big-1'] ?? '', /could not write on the disk: E[A-Z]+/);
  assert.equal(execs, 0, 'the container is not asked about a file that was never written');
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: tmp(), libraryDisks: [{ slug: 'big-1', name: 'Big', root, downloads: 'on', parked: null }] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as never as Record<string, unknown>;
  const store = new Map<string, unknown>();
  sm.state = { get: (k: string) => store.get(k) ?? null, set: (k: string, v: unknown) => void store.set(k, v) };
  sm.placementOn = () => true;
  sm.mounted = () => true;
  sm.dockerCmd = async () => '';
  const r = await (sm.seeFromInside as (by: string, rc: () => Promise<void>) => Promise<string>).call(sm, 'start', async () => {});
  assert.equal(r, 'ok', 'the engines start: only that disk waits');
  assert.match(seenWords(store.get(SEEN_KEY) as never, (s) => s), /big-1 not seen \(could not write on the disk: E[A-Z]+\)/);
});

test('the look at a disk writes without holding Core, and a disk that does not answer within its limit is not seen', async () => {
  const root = tmp();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const { record } = await seeDisksInside([{ slug: 'slow-disk', root }], 'start', {
    docker: async () => '',
    recreate: async () => {},
    log: () => {},
    mounted: () => true,
    // A sleeping disk that never spins up: the write never ends.
    write: () => new Promise<void>(() => {}),
    limitMs: 60,
  });
  clearInterval(timer);
  assert.deepEqual(record.disks, { 'slow-disk': 'not seen' });
  assert.match(record.why!['slow-disk'], /the disk did not answer within 0\.06 s/);
  assert.ok(ticks > 3, 'Core went on meanwhile');
  // The real write is asynchronous: no synchronous file call on a library disk in the look.
  const src = fs.readFileSync(new URL('../src/stack/diskseen.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /writeFileSync|mkdirSync|makeDirOnDisk\(|rmSync/);
});

test('with the kill switch on, a disk not seen makes nothing again and nothing new is set up on a disk that is on', async () => {
  const root = tmp();
  const { StackManager, downloadDisksToSet } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: tmp(), libraryDisks: [{ slug: 'blue-box', name: 'Blue Box', root, downloads: 'on', parked: null }] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as unknown as SM;
  (sm as unknown as { setHolds: (h: string[]) => void }).setHolds([]);
  const store = new Map<string, unknown>();
  sm.state = { get: <T>(k: string) => (store.get(k) as T) ?? null, set: (k, v) => void store.set(k, v) };
  sm.placementOn = () => false;
  sm.phase = 'ready';
  const calls: string[] = [];
  sm.dockerCmd = async (args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'exec') throw new Error('exit 1');
    return '';
  };
  await sm.restartService('qbittorrent');
  assert.ok(!calls.includes('compose -f'), 'nothing made again');
  // The set-up at a start: only a draining disk (its clients parked, its way back); a disk on is left as it is.
  const disks = [
    { slug: 'blue-box', root, downloads: 'on' as const, parked: null },
    { slug: 'elm-tree', root, downloads: 'draining' as const, parked: { since: 1, why: 'draining' as const } },
  ];
  assert.deepEqual(downloadDisksToSet(disks, false).map((d) => d.slug), ['elm-tree']);
  assert.deepEqual(downloadDisksToSet(disks, true).map((d) => d.slug), ['blue-box', 'elm-tree']);
});
