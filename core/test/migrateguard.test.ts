import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-move-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
// A stand-in rsync that follows a plan: line N of the plan is "<seconds to run> <exit code>" for run N.
// Every run is recorded (its arguments), so a test can see how many ran and with what.
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const PLAN = path.join(tmp, 'plan');
const RUNS = path.join(tmp, 'runs');
fs.writeFileSync(
  path.join(bin, 'rsync'),
  `#!/bin/sh
echo "$*" >> "${RUNS}"
n=$(($(wc -l < "${RUNS}")))
set -- $(sed -n "\${n}p" "${PLAN}")
sleep "\${1:-0}"
echo "stand-in rsync: run $n" >&2
exit "\${2:-0}"
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const GIB = 2 ** 30;
const plan = (...lines: string[]) => {
  fs.writeFileSync(PLAN, lines.join('\n') + '\n');
  fs.writeFileSync(RUNS, '');
};
const runs = () => fs.readFileSync(RUNS, 'utf8').split('\n').filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = 8000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await sleep(20);
  assert.ok(ok(), 'timed out waiting');
};

type Move = {
  phase: string; step?: string; error?: string; warning?: string; pid?: number; pass?: number; copiedAt?: string; disksAway?: boolean; pausedDownloads?: boolean; engineHold?: boolean; plexStopped?: boolean; finishedAt?: string; sourceUuid?: string; targetUuid?: string;
  sourceOffline?: boolean; renamed?: boolean;
  source?: string; target?: string; sourceName?: string; targetName?: string; totalBytes?: number; targetBaseBytes?: number;
};
type Priv = {
  comeBack: () => Promise<void>;
  uuidAt: (mount: string) => Promise<string | null>;
  copy: (attachTo?: number) => Promise<void>;
  rsync: (del: boolean) => Promise<{ code: number | null; err: string }>;
  doSwitch: () => Promise<void>;
  mounted: (p: string) => boolean;
  copiedNow: () => Promise<number | undefined>;
  poll: number;
  wait: (ms: number) => Promise<void>;
  plexRunning: () => Promise<boolean>;
  quitPlex: () => Promise<boolean>;
  startPlex: () => Promise<void>;
  pauseDownloads: () => Promise<boolean>;
  resumeDownloads: () => Promise<boolean>;
};

/** A library move over a fake stack; the two disks are "there" unless a test says otherwise. */
async function rig(migrate: Move, mem = new Map<string, unknown>()) {
  const { LibraryMigration } = await import('../src/system/migrate.ts');
  if (!mem.has('migrate')) mem.set('migrate', migrate);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const calls: string[] = [];
  const logs: string[] = [];
  const stack = {
    hold: async (r: string) => void calls.push(`hold ${r}`),
    release: async (r: string) => void calls.push(`release ${r}`),
    apply: () => void calls.push('apply'),
    holds: () => (mem.get('test.holds') as string[]) ?? [],
  };
  const settings = { get: () => ({ libraryRoot: '/Volumes/Old/CineHarbor', libraryDisks: [] }) };
  // (Other work that must not be cut: a test sets 'test.busy' to its name.)
  const m = new LibraryMigration(state as never, settings as never, stack as never, () => (mem.get('test.busy') as string) ?? null, (x) => void logs.push(x));
  /** Messages to the owner (Telegram). */
  const told: string[] = [];
  m.notify = (event) => void told.push(event);
  const p = m as unknown as Priv;
  p.poll = 20;
  p.wait = async () => {};
  p.mounted = () => true;
  p.plexRunning = async () => true;
  p.quitPlex = async () => (calls.push('quit plex'), true);
  p.startPlex = async () => void calls.push('start plex');
  p.pauseDownloads = async () => (calls.push('pause downloads'), true);
  p.resumeDownloads = async () => (calls.push('resume downloads'), true);
  return { m, p, mem, calls, logs, told, now: () => mem.get('migrate') as Move };
}

const COPY: Move = { phase: 'copying', source: '/src', target: '/dst', sourceName: 'src', targetName: 'dst', totalBytes: 100 * GIB, targetBaseBytes: 0 };
const SWITCH: Move = { phase: 'switching', step: 'sync', source: '/Volumes/Old', target: '/Volumes/New', sourceName: 'Old', targetName: 'New' };

test('a library copy cannot start while "Stop everything" is on', async () => {
  const { m, mem } = await rig({ phase: 'idle' });
  mem.set('quiet.all', { phase: 'stopped' });
  await assert.rejects(() => m.start('/Volumes/New'), /stop_everything_on/);
  assert.equal((mem.get('migrate') as Move).phase, 'idle');
});

test('the switch does not begin while one of the two disks is not really connected', async () => {
  // A path under /Volumes whose disk is gone is an empty folder on the Mac's own disk: the copy with --delete
  // would empty the new disk (or fill the Mac's disk with the library).
  plan();
  const { m, p, now } = await rig({ phase: 'copied', copiedAt: 'x', source: '/Volumes/Old', target: '/Volumes/New', sourceName: 'Old', targetName: 'New' });
  p.mounted = (d) => d !== '/Volumes/Old';
  await assert.rejects(() => m.switchNow(), /disk_not_connected/);
  assert.equal(now().phase, 'copied');
  await sleep(200);
  assert.deepEqual(runs(), [], 'no rsync was started');
});

test('the switch is refused when the two paths no longer hold the two disks the copy began with', async () => {
  // After a disk dropped off and names were changed by hand, "the old disk's path" can hold the new disk:
  // a copy with --delete would then run from the half-copied new disk onto the library itself.
  plan();
  const { m, p, now } = await rig({ phase: 'copied', copiedAt: 'x', source: '/Volumes/Old', target: '/Volumes/New', sourceName: 'Old', targetName: 'New', sourceUuid: 'OLD-1', targetUuid: 'NEW-1' } as Move);
  p.uuidAt = async (mount) => (mount === '/Volumes/Old' ? 'NEW-1' : 'OLD-1');
  await assert.rejects(() => m.switchNow(), /disk_changed/);
  assert.equal(now().phase, 'copied');
  // A disk that cannot be identified is not trusted either.
  p.uuidAt = async () => null;
  await assert.rejects(() => m.switchNow(), /disk_changed/);
  // The right two disks: the switch begins — once, also when the button is pressed twice.
  p.uuidAt = async (mount) => (mount === '/Volumes/Old' ? 'OLD-1' : 'NEW-1');
  let switches = 0;
  p.doSwitch = async () => void switches++;
  const twice = await Promise.allSettled([m.switchNow(), m.switchNow()]);
  assert.deepEqual(twice.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(now().phase, 'switching');
  assert.equal(switches, 1);

  // …and during the switch, before each copy that deletes:
  const b = await rig({ ...SWITCH, sourceUuid: 'OLD-1', targetUuid: 'NEW-1' } as Move);
  let swapped = false;
  b.p.uuidAt = async (mount) => ((mount === '/Volumes/Old') !== swapped ? 'OLD-1' : 'NEW-1');
  b.p.rsync = async () => {
    b.calls.push('rsync --delete');
    swapped = true;
    return { code: 0, err: '' };
  };
  await b.p.doSwitch();
  assert.deepEqual(b.calls, ['pause downloads', 'rsync --delete', 'apply', 'resume downloads']);
  assert.equal(b.now().error, 'disk_changed');
});

test('the copy\'s target is never taken for the library disk "under another name" (it is called "<name> 2" and has the library\'s folders)', async (t) => {
  const { renamedLibraryDisk } = await import('../src/system/disks.ts');
  const { copyTargetMount } = await import('../src/system/migrate.ts');
  t.mock.method(fs, 'existsSync', () => true); // every disk here has the library's folders: the copy made them
  const root = '/Volumes/Library/CineHarbor';
  const target = '/Volumes/Library 2';
  // The old disk dropped off; only the copy's target is there. It is not the library.
  assert.equal(renamedLibraryDisk(root, ['/', target], [target]), null);
  // The old disk came back as "Library 1", next to the target: that one is the library.
  assert.equal(renamedLibraryDisk(root, ['/Volumes/Library 1', target], [target]), '/Volumes/Library 1');
  // Which mount is a copy's target, by the state of the move:
  for (const phase of ['copying', 'copied', 'switching', 'error']) assert.equal(copyTargetMount({ phase, target } as never), target, phase);
  for (const phase of ['idle', 'done']) assert.equal(copyTargetMount({ phase, target } as never), null, phase);
});

test('a disk that drops off during the switch: no copy with --delete is started after it, everything comes back on the old disk', async () => {
  // …before the downtime begins:
  const a = await rig({ ...SWITCH });
  let there = true;
  a.p.mounted = () => there;
  a.p.rsync = async (del) => {
    a.calls.push(`rsync${del ? ' --delete' : ''}`);
    there = false; // the old disk drops off the bus during the first of the two copies
    return { code: 23, err: 'read errors' };
  };
  await a.p.doSwitch();
  assert.deepEqual(a.calls, ['pause downloads', 'rsync --delete', 'apply', 'resume downloads']);
  assert.equal(a.now().phase, 'copied');
  assert.equal(a.now().error, 'disk_not_connected');
  assert.deepEqual(a.told, ['switch_back']);

  // …or after the engines and Plex were stopped:
  const b = await rig({ ...SWITCH });
  there = true;
  b.p.mounted = () => there;
  b.p.rsync = async () => (b.calls.push('rsync --delete'), { code: 0, err: '' });
  b.p.quitPlex = async () => {
    b.calls.push('quit plex');
    there = false;
    return true;
  };
  await b.p.doSwitch();
  assert.deepEqual(b.calls, ['pause downloads', 'rsync --delete', 'hold library_switch', 'quit plex', 'release library_switch', 'start plex', 'resume downloads']);
  assert.equal(b.now().phase, 'copied');
  assert.equal(b.now().error, 'disk_not_connected');
});

test('after a restart in the middle of a switch, its copy (with --delete) is stopped before things are put back', async () => {
  plan('30 0');
  const a = await rig({ ...SWITCH, source: '/src', target: '/dst' });
  void a.p.rsync(true).catch(() => {});
  await until(() => !!a.now().pid && runs().length === 1);
  const pid = a.now().pid!;
  try {
    assert.ok(alive(pid));
    // CineHarbor "restarts": a new instance over the same stored state.
    const b = await rig(a.now(), a.mem);
    await b.m.resume();
    assert.equal(alive(pid), false, 'the old rsync is gone');
    assert.equal(b.now().phase, 'copied');
    assert.equal(b.now().error, 'interrupted');
  } finally {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }
});

test('a first copy that stops early with most of the library still to go carries on by itself', async () => {
  plan('0 23', '0 0');
  const { p, now, logs, told } = await rig({ ...COPY });
  p.copiedNow = async () => [0, 40, 100][runs().length] * GIB; // 40% when the first run stops (a disk dropped off for a moment)
  await p.copy();
  assert.deepEqual(told, ['copy_done']);
  assert.equal(runs().length, 2);
  assert.ok(!runs().some((r) => r.includes('--delete')), 'the first copy never deletes');
  assert.equal(now().phase, 'copied');
  assert.equal(now().warning, undefined);
  assert.equal(now().pass, 2);
  assert.ok(logs.some((l) => /stopped early/.test(l)));
});

test('a first copy that ends with an error and nothing new copied is not tried for ever; it can be tried again by hand', async () => {
  plan('0 1', '0 1', '0 0');
  const { m, p, now, told } = await rig({ ...COPY });
  p.copiedNow = async () => [0, 50, 50, 100][runs().length] * GIB;
  await p.copy();
  assert.deepEqual(told, ['copy_failed']);
  assert.equal(runs().length, 2, 'one more run after real progress, none after a run that copied nothing');
  assert.equal(now().phase, 'error');
  assert.equal((await m.status()).canRetry, true);
  // "Try again": carries on from what is already there.
  await m.retry();
  await until(() => now().phase !== 'copying');
  assert.equal(runs().length, 3);
  assert.equal(now().phase, 'copied');
  assert.equal(now().error, undefined);
});

test('a run cut short before it copied anything is not called done: with the disk back it stops as failed, with the disk away it waits and carries on', async () => {
  // The cable dropped again while the second run was still listing the files.
  plan('0 23', '0 23');
  const a = await rig({ ...COPY });
  a.p.copiedNow = async () => [0, 60, 60][runs().length] * GIB;
  await a.p.copy();
  assert.equal(a.now().phase, 'error', '60% is not "copied"');
  assert.equal((await a.m.status()).canRetry, true);

  plan('0 23', '0 23', '0 0');
  const b = await rig({ ...COPY });
  b.p.copiedNow = async () => [0, 60, 60, 100][runs().length] * GIB;
  let checks = 0;
  b.p.mounted = () => !(runs().length === 2 && checks++ < 2); // still away when the second run has ended
  await b.p.copy();
  assert.equal(runs().length, 3);
  assert.equal(b.now().phase, 'copied');
  assert.equal(b.now().disksAway, undefined);
});

test('an exit file the shell has made but not yet written its code into is not read as a killed rsync: the wait goes on until the code is there', async () => {
  // What `echo $? > file` does, slowed down: the file is made empty first, and the code is written a moment later.
  // Read in between as "no code", a copy that was going well stopped as failed (and a switch went back to the old disk).
  const { p } = await rig({ ...COPY });
  const q = p as unknown as { runFiles: () => { exit: string }; waitRsync: (pid: number) => Promise<{ code: number | null }> };
  const exit = q.runFiles().exit;
  fs.rmSync(exit, { force: true });
  const shell = spawn('/bin/sh', ['-c', ': > "$CH_EXIT"; sleep 0.4; echo 23 > "$CH_EXIT"'], { stdio: 'ignore', env: { ...process.env, CH_EXIT: exit } });
  await until(() => fs.existsSync(exit));
  // (A wait that never ends fails here, in place of hanging the whole run.)
  const ended = async (pid: number, then?: () => void) => {
    let ran: { code: number | null } | undefined;
    void q.waitRsync(pid).then((r) => (ran = r));
    then?.();
    await until(() => !!ran);
    return ran!.code;
  };
  assert.equal(await ended(shell.pid!), 23);

  // A shell that is gone and left the file empty (killed in the middle) is still "no code".
  fs.rmSync(exit, { force: true });
  const killed = spawn('/bin/sh', ['-c', ': > "$CH_EXIT"; exec sleep 30'], { stdio: 'ignore', env: { ...process.env, CH_EXIT: exit } });
  await until(() => fs.existsSync(exit));
  assert.equal(await ended(killed.pid!, () => killed.kill('SIGKILL')), null);
});

test('downloads the switch paused are resumed later when the engines were not up yet (not left paused for good)', async () => {
  const { p, now, calls } = await rig({ phase: 'copied', engineHold: true, pausedDownloads: true } as Move);
  let tries = 0;
  p.resumeDownloads = async () => {
    calls.push('resume downloads');
    return ++tries >= 3;
  };
  await p.comeBack();
  await until(() => now().pausedDownloads === false);
  assert.equal(tries, 3);
  // A next switch that finds them still paused (by the earlier switch) keeps the duty to resume them.
  const b = await rig({ ...SWITCH, pausedDownloads: true } as Move);
  b.p.pauseDownloads = async () => false; // "already paused": nothing new was paused
  b.p.mounted = () => false;
  await b.p.doSwitch();
  assert.ok(b.calls.includes('resume downloads'));
});

test('a restart that cut the end of a switch short: the engines, Plex and the downloads still come back, and an update waits for that', async () => {
  // The phase is written before the engines, Plex and the downloads are brought back (that takes minutes).
  const cut = { phase: 'done', finishedAt: 'x', engineHold: true, plexStopped: true, pausedDownloads: true, source: '/Volumes/Lib', sourceName: 'Lib' } as Move;
  const { m, calls, now } = await rig({ ...cut });
  await m.resume();
  await until(() => now().plexStopped === false);
  assert.deepEqual(calls, ['release library_switch', 'start plex', 'resume downloads']);
  assert.equal(now().engineHold, false);
  assert.equal(now().pausedDownloads, false);
  // An update that was waiting for the switch keeps waiting until then.
  const { Updater } = await import('../src/updater/updater.ts');
  const busy = (migrate: unknown) => {
    const u = new Updater({ get: (k: string) => (k === 'migrate' ? migrate : null), set: () => {} } as never, path.join(tmp, 'app'), 'k');
    return (u as unknown as { busyReason(): string | null }).busyReason();
  };
  assert.equal(busy(cut), 'library_switch_running');
  assert.equal(busy({ phase: 'copied', engineHold: false, plexStopped: true }), 'library_switch_running');
  assert.equal(busy({ phase: 'done', engineHold: false, plexStopped: false, pausedDownloads: false }), null);
  assert.equal(busy({ phase: 'copying' }), null);
});

test('"Switch now" waits while a library disk is disconnected on purpose (starting everything again in the middle would send the switch back)', async () => {
  const ready = { phase: 'copied', copiedAt: 'x', source: '/Volumes/Old', target: '/Volumes/New', sourceName: 'Old', targetName: 'New' } as Move;
  const out = await rig({ ...ready });
  out.mem.set('disks.disconnected', { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped' });
  await assert.rejects(() => out.m.switchNow(), /disk_disconnected/);
  // Also when only the engines' hold is left of it.
  const held = await rig({ ...ready });
  held.mem.set('test.holds', ['disk_disconnected:fast']);
  await assert.rejects(() => held.m.switchNow(), /disk_disconnected/);
  for (const r of [out, held]) {
    assert.equal(r.now().phase, 'copied');
    assert.deepEqual(r.calls, [], 'nothing was stopped');
  }
});

test('while the last switch is still bringing everything back, a new switch waits, and closing the card does not drop what is left to do', async () => {
  const duties = { engineHold: true, plexStopped: true, pausedDownloads: true };
  // "Switch now" pressed while the come-back of the switch before it (rolled back, or cut off by a restart) still runs.
  const again = await rig({ phase: 'copied', copiedAt: 'x', source: '/Volumes/Old', target: '/Volumes/New', sourceName: 'Old', targetName: 'New', ...duties } as Move);
  await assert.rejects(() => again.m.switchNow(), /coming_back/);
  assert.equal(again.now().phase, 'copied');

  // A come-back that ends after a new switch has begun leaves that switch's flags alone.
  const late = await rig({ phase: 'copied', ...duties } as Move);
  let open!: () => void;
  const slow = new Promise<void>((r) => (open = r));
  (late.m as unknown as { stack: { release: () => Promise<void> } }).stack.release = async () => slow;
  const coming = late.p.comeBack();
  late.mem.set('migrate', { phase: 'switching', step: 'stopping', engineHold: true, plexStopped: true, pausedDownloads: true });
  open();
  await coming;
  assert.equal(late.now().engineHold, true, 'the engines are held by the new switch: it must let them go at its end');

  // "Close" (or "Cancel move") while Plex and the downloads are not back yet: after a restart they still come back.
  for (const act of ['dismiss', 'cancel'] as const) {
    const r = await rig({ phase: act === 'dismiss' ? 'done' : 'copied', ...duties } as Move);
    r.m[act]();
    assert.equal(r.now().phase, 'idle');
    await r.m.resume(); // CineHarbor starts again
    await until(() => r.now().plexStopped === false);
    assert.deepEqual(r.calls, ['release library_switch', 'start plex', 'resume downloads'], act);
  }
});

test('a process id left over from before a reboot is forgotten (cancel must not signal some other program)', async () => {
  const { m, now } = await rig({ ...COPY, phase: 'copied', copiedAt: 'x', pid: 4_194_000 });
  await m.resume();
  assert.equal(now().pid, undefined);
});

test('"try again" is only for a first copy that failed, and only with both disks connected', async () => {
  const cut = await rig({ ...COPY, phase: 'error', error: 'interrupted_check_disks', copiedAt: 'x' });
  assert.equal((await cut.m.status()).canRetry, false);
  await assert.rejects(() => cut.m.retry(), /not_ready/);
  const running = await rig({ ...COPY });
  await assert.rejects(() => running.m.retry(), /not_ready/);
  const gone = await rig({ ...COPY, phase: 'error', error: 'rsync 12: x' });
  gone.p.mounted = () => false;
  await assert.rejects(() => gone.m.retry(), /disk_not_connected/);
  assert.equal(gone.now().phase, 'error');
  const stopped = await rig({ ...COPY, phase: 'error', error: 'rsync 12: x' });
  stopped.mem.set('quiet.all', { phase: 'waiting' });
  await assert.rejects(() => stopped.m.retry(), /stop_everything_on/);
  // …but not while everything is coming back ("starting"): nothing is stopped or about to be.
  plan('0 0');
  stopped.mem.set('quiet.all', { phase: 'starting' });
  await stopped.m.retry();
  await until(() => stopped.now().phase !== 'copying');
});

test('files that could not be read, with everything else copied: done with a warning (the switch copies them again)', async () => {
  plan('0 23');
  const { p, now } = await rig({ ...COPY });
  p.copiedNow = async () => 99 * GIB;
  await p.copy();
  assert.equal(runs().length, 1);
  assert.equal(now().phase, 'copied');
  assert.match(now().warning ?? '', /stand-in rsync: run 1/);
});

test('an rsync from before a restart is waited for, not started over; one that ended without saying how is run again', async () => {
  plan('1 23');
  const a = await rig({ ...COPY });
  void a.p.rsync(false).catch(() => {});
  await until(() => !!a.now().pid && runs().length === 1);
  const b = await rig(a.now(), a.mem);
  b.p.copiedNow = async () => 98 * GIB;
  await b.p.copy(a.now().pid);
  assert.equal(runs().length, 1, 'the running rsync was picked up');
  assert.equal(b.now().phase, 'copied');

  plan('30 0', '0 0');
  const c = await rig({ ...COPY });
  void c.p.rsync(false).catch(() => {});
  await until(() => !!c.now().pid && runs().length === 1);
  const pid = c.now().pid!;
  const d = await rig(c.now(), c.mem);
  d.p.copiedNow = async () => 100 * GIB;
  let over = false;
  const waiting = d.p.copy(pid).then(() => (over = true));
  await sleep(100);
  process.kill(-pid, 'SIGKILL'); // dies without leaving an exit code
  // (A wait that never gives up on a killed shell fails here, in place of waiting for ever.)
  await until(() => over);
  await waiting;
  assert.equal(runs().length, 2);
  assert.equal(d.now().phase, 'copied');
});

test('the old disk gets a name that fits its format (an exFAT label holds 11 characters)', async () => {
  const { oldDiskNames } = await import('../src/system/migrate.ts');
  assert.deepEqual(oldDiskNames('Library'), ['Library old']);
  assert.deepEqual(oldDiskNames('Elements'), ['Elements old', 'Element old']);
  assert.deepEqual(oldDiskNames('Seagate Backup Plus'), ['Seagate Backup Plus old', 'Seagate old']);
  for (const n of ['Library', 'Elements', 'Seagate Backup Plus', 'My Passport']) assert.ok(oldDiskNames(n).at(-1)!.length <= 11);
});

test('a restart in the middle of the switch\'s own pause or of quitting Plex: the downloads and Plex still come back', async () => {
  const never = () => new Promise<never>(() => {});
  // CineHarbor stops while the pause is still being made (qBittorrent slow to answer).
  const a = await rig({ ...SWITCH });
  a.p.rsync = async () => ({ code: 0, err: '' });
  a.p.pauseDownloads = never;
  void a.p.doSwitch();
  await until(() => a.now().pausedDownloads === true);
  const afterA = await rig({ phase: 'idle' }, a.mem); // the same saved state, a new run
  afterA.p.uuidAt = async () => null;
  await afterA.m.resume();
  await until(() => afterA.calls.includes('resume downloads'));

  // …or while Plex is being quit (it can take a minute).
  const b = await rig({ ...SWITCH });
  b.p.rsync = async () => ({ code: 0, err: '' });
  b.p.quitPlex = never;
  void b.p.doSwitch();
  await until(() => b.now().plexStopped === true);
  const afterB = await rig({ phase: 'idle' }, b.mem);
  afterB.p.uuidAt = async () => null;
  await afterB.m.resume();
  await until(() => afterB.calls.includes('start plex'));

  // Plex that was not running is not started afterwards.
  const c = await rig({ ...SWITCH });
  c.p.rsync = async () => ({ code: 0, err: '' });
  c.p.plexRunning = async () => false;
  c.p.quitPlex = async () => (c.calls.push('quit plex'), false);
  c.p.mounted = () => !c.calls.includes('quit plex'); // then a disk drops: everything comes back
  await c.p.doSwitch();
  assert.ok(!c.calls.includes('start plex'), c.calls.join(' | '));
  assert.equal(c.now().phase, 'copied');

  // Plex that came up between the two looks (starting at login after a reboot) was quit by the switch: started again.
  const d = await rig({ ...SWITCH });
  d.p.rsync = async () => ({ code: 0, err: '' });
  d.p.plexRunning = async () => false;
  d.p.quitPlex = async () => (d.calls.push('quit plex'), true);
  d.p.mounted = () => !d.calls.includes('quit plex');
  await d.p.doSwitch();
  assert.ok(d.calls.includes('start plex'), d.calls.join(' | '));
});

test('no new copy while the last switch is still bringing the engines and Plex back; a record that carries that duty into a copy is still finished at start', async () => {
  const a = await rig({ phase: 'idle', engineHold: true, plexStopped: true } as Move);
  await assert.rejects(() => a.m.start('/Volumes/New'), /coming_back/);
  assert.equal(a.now().phase, 'idle');
  // Written by a build that still let the copy begin: the engines must not stay held for the whole copy.
  plan('0 0');
  const c = await rig({ ...COPY, engineHold: true, plexStopped: true } as Move);
  await c.m.resume();
  await until(() => c.now().plexStopped === false && c.now().engineHold === false);
  assert.ok(c.calls.includes('release library_switch') && c.calls.includes('start plex'), c.calls.join(' | '));
  await until(() => c.now().phase !== 'copying');
});

test('the old disk is noted as offline before it is taken offline: a restart right then mounts it again', async () => {
  // A stand-in diskutil that records what it is asked (there is none on Linux).
  const LOG = path.join(tmp, 'diskutil.log');
  fs.writeFileSync(LOG, '');
  fs.writeFileSync(path.join(bin, 'diskutil'), `#!/bin/sh\necho "$*" >> "${LOG}"\nexit 0\n`, { mode: 0o755 });
  try {
    const a = await rig({ ...SWITCH, sourceUuid: 'OLD-1', targetUuid: 'NEW-1' } as Move);
    a.p.uuidAt = async (mount) => (mount === '/Volumes/Old' ? 'OLD-1' : 'NEW-1');
    a.p.rsync = async () => ({ code: 0, err: '' });
    // CineHarbor stops while the Mac is unmounting the old disk.
    (a.m as unknown as { unmount: () => Promise<string | null> }).unmount = () => new Promise(() => {});
    void a.p.doSwitch();
    await until(() => a.now().step === 'unmount');
    assert.equal(a.now().sourceOffline, true, 'noted before the unmount');
    fs.writeFileSync(LOG, '');
    const after = await rig({ phase: 'idle' }, a.mem);
    await after.m.resume();
    await until(() => after.now().phase === 'copied' && after.now().engineHold === false);
    assert.match(fs.readFileSync(LOG, 'utf8'), /^mount OLD-1$/m, 'the library disk is mounted again');
    assert.ok(after.calls.includes('start plex'));
  } finally {
    fs.rmSync(path.join(bin, 'diskutil'));
  }
});

test('items being moved between disks (or Organize) that began during the switch\'s first copy: the engines are not stopped under them — the switch goes back', async () => {
  const { m: _m, p, mem, calls, now } = await rig({ ...SWITCH });
  p.rsync = async () => {
    calls.push('rsync --delete');
    mem.set('test.busy', 'move_running'); // started from the other device while the copy ran
    return { code: 0, err: '' };
  };
  await p.doSwitch();
  assert.deepEqual(calls, ['pause downloads', 'rsync --delete', 'apply', 'resume downloads'], 'no hold, Plex untouched');
  assert.equal(now().phase, 'copied');
  assert.equal(now().error, 'move_running');
});

test("no library copy and no switch begins while the engines' host is being moved: both stop and start the engines", async () => {
  const moving = () => new Map<string, unknown>([['host.switch', { from: 'orbstack', to: 'docker-desktop', phase: 'up', at: 1, phaseAt: 1, steps: [] }]]);
  const a = await rig({ phase: 'idle' } as Move, moving());
  await assert.rejects(() => a.m.start('/Volumes/New'), /host_switch_running/);
  assert.equal(a.now().phase, 'idle');
  const b = await rig({ ...SWITCH, phase: 'copied' } as Move, moving());
  await assert.rejects(() => b.m.switchNow(), /host_switch_running/);
  assert.equal(b.now().phase, 'copied');
});
