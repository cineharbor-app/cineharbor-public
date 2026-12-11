// Giving library disks back as "<name> 1" their names back from "Start everything again" and "Connected, start
// everything": the real StackManager over a stand-in `df` and `diskutil` (there are none on Linux), with real time,
// against the 20 seconds after which the route answers "on its way" and a refusal is never seen.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-nameback-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const mountsFile = path.join(tmp, 'mounts');
const renames = path.join(tmp, 'renames');
/** Seconds the Mac takes over a rename (a slow Mac), or nothing. */
const slowFile = path.join(tmp, 'slow');
fs.writeFileSync(path.join(bin, 'df'), `#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\nn=10; while IFS= read -r m; do n=$((n+1)); echo "/dev/disk$n 100 10 90 10% $m"; done < '${mountsFile}'\n`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'mount'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
// The rename "works" as a command, but the disk stays at "<name> 1" (a ghost folder holds its place under /Volumes).
fs.writeFileSync(path.join(bin, 'diskutil'), `#!/bin/sh\nif [ "$1" = rename ]; then [ -f '${slowFile}' ] && sleep "$(cat '${slowFile}')"; echo "$2 -> $3" >> '${renames}'; exit 0; fi\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const renamed = () => (fs.existsSync(renames) ? fs.readFileSync(renames, 'utf8').trim().split('\n') : []);

function setup(t: import('node:test').TestContext, mounts: string[], folders: string[], slow?: number) {
  fs.writeFileSync(mountsFile, mounts.join('\n') + '\n');
  fs.rmSync(renames, { force: true });
  fs.rmSync(slowFile, { force: true });
  if (slow) fs.writeFileSync(slowFile, String(slow));
  const real = fs.existsSync;
  t.mock.method(fs, 'existsSync', (p: string) => (String(p).startsWith('/Volumes/') ? folders.includes(String(p)) : real(p)));
}

/** A real StackManager, and the fake stack the requests see (holds as given; the rename-back and the look real). */
async function stackOf(settings: { get: () => unknown }, holds: string[]) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const sm = new StackManager(settings as never, { get: () => ({}) } as never);
  (sm as unknown as { log: (m: string) => void }).log = () => {};
  const real = sm as unknown as Record<string, (...a: unknown[]) => unknown>;
  return {
    holds: () => [...holds],
    release: async () => {},
    status: async () => ({ phase: 'idle' }),
    restoreDiskNames: (...a: unknown[]) => real.restoreDiskNames.apply(sm, a),
    seenUnderOtherName: (...a: unknown[]) => real.seenUnderOtherName?.apply(sm, a),
  };
}

async function stoppedQuietAll(settings: { get: () => unknown }) {
  const { QuietAll, HOLD } = await import('../src/system/quietall.ts');
  const mem = new Map<string, unknown>([['quiet.all', { phase: 'stopped', ejected: ['/Volumes/Lib', '/Volumes/Fast'] }]]);
  const state = { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const q = new QuietAll((await stackOf(settings, [HOLD])) as never, settings as never, state as never, () => {}, () => null);
  (q as unknown as { tick: () => Promise<void> }).tick = async () => {};
  return { q, mem };
}

/** What the screen is told: the refusal, or "on its way" when the route stopped waiting. */
async function tap(work: Promise<unknown>): Promise<string> {
  const { answerSoon } = await import('../src/routes/soon.ts');
  return answerSoon(work).then((r) => (r.done ? 'ok' : 'on its way (no answer seen)'), (e: Error) => e.message);
}

test('two library disks whose names cannot be given back are both answered as connected under another name, before the route stops waiting', { timeout: 60_000 }, async (t) => {
  setup(t, ['/Volumes/Lib 1', '/Volumes/Fast 1'], ['/Volumes/Lib 1/CineHarbor/Movies', '/Volumes/Lib 1/CineHarbor/.downloads', '/Volumes/Fast 1/CineHarbor/TV']);
  const settings = { get: () => ({ libraryRoot: '/Volumes/Lib/CineHarbor', libraryDisks: [{ slug: 'fast', name: 'Fast', root: '/Volumes/Fast/CineHarbor' }], vpn: { provider: 'none' } }) };
  const { q, mem } = await stoppedQuietAll(settings);
  assert.equal(await tap(q.resume()), 'disk_other_name: Lib 1, Fast 1');
  // Both renames were asked for; nothing was started.
  assert.deepEqual(renamed(), ['/Volumes/Lib 1 -> Lib', '/Volumes/Fast 1 -> Fast']);
  assert.equal((mem.get('quiet.all') as { phase: string }).phase, 'stopped');
});

test('"Connected, start everything" on a slow Mac: a disk whose name cannot be given back is answered as connected under another name', { timeout: 60_000 }, async (t) => {
  setup(t, ['/Volumes/Fast 1'], ['/Volumes/Fast 1/CineHarbor/TV'], 4);
  const main = path.join(tmp, 'library'); // a path that counts as mounted on any machine
  const settings = { get: () => ({ libraryRoot: main, libraryDisks: [{ slug: 'fast', name: 'Fast', root: '/Volumes/Fast/CineHarbor' }], vpn: { provider: 'none' } }) };
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>([['disks.disconnected', { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped', plexWasRunning: true }]]);
  const state = { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const started: string[] = [];
  const d = new LibraryDisks(settings as never, (await stackOf(settings, ['disk_disconnected:fast'])) as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as unknown as Record<string, unknown>, { startPlex: async () => void started.push('plex'), quitPlex: async () => true });
  assert.equal(await d.reconnect().then(() => 'ok', (e: Error) => e.message), 'disk_other_name: Fast 1');
  assert.deepEqual(renamed(), ['/Volumes/Fast 1 -> Fast']);
  assert.deepEqual(started, []);
});

test('two devices tapping "Start everything again" at the same moment are both told the disk is connected under another name', { timeout: 90_000 }, async (t) => {
  // A slow Mac: the one try takes most of the time a request may wait, so a second try after it would be too late.
  setup(t, ['/Volumes/Lib 1'], ['/Volumes/Lib 1/CineHarbor/Movies', '/Volumes/Lib 1/CineHarbor/.downloads'], 8);
  const settings = { get: () => ({ libraryRoot: '/Volumes/Lib/CineHarbor', libraryDisks: [], vpn: { provider: 'none' } }) };
  const { q } = await stoppedQuietAll(settings);
  const [phone, computer] = await Promise.all([tap(q.resume()), tap(q.resume())]);
  assert.deepEqual([phone, computer], ['disk_other_name: Lib 1', 'disk_other_name: Lib 1']);
  // Both taps shared the one try.
  assert.deepEqual(renamed(), ['/Volumes/Lib 1 -> Lib']);
});

test('a rename-back that did not take says in the log what to do next, and never to rename the disk in Finder to the name it already has', { timeout: 60_000 }, async (t) => {
  setup(t, ['/Volumes/Lib 1'], ['/Volumes/Lib 1/CineHarbor/Movies', '/Volumes/Lib 1/CineHarbor/.downloads']);
  const { StackManager } = await import('../src/stack/manager.ts');
  const settings = { get: () => ({ libraryRoot: '/Volumes/Lib/CineHarbor', libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never);
  const logs: string[] = [];
  (sm as unknown as { log: (m: string) => void }).log = (m) => void logs.push(m);
  assert.deepEqual(await sm.restoreDiskNames(0), [{ root: '/Volumes/Lib/CineHarbor', name: 'Lib 1' }]);
  assert.deepEqual(renamed(), ['/Volumes/Lib 1 -> Lib']);
  const last = logs.at(-1) ?? '';
  assert.doesNotMatch(last, /rename/i, last);
  assert.match(last, /eject "Lib 1" safely, unplug it and plug it in again/);
});
