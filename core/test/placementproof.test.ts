import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiskImageProbe, PROBE_KEY, PROBE_PREVIOUS_KEY, PROBE_ROUND, fsKindOf, imageOf, isProbeName, mountOf, probeArgv, probeLines, probePassedFor, probePreviousLines, probeRefusedWords, volumeName, type ProbeRecord } from '../src/system/placementproof.ts';
import { externalPartitions, parseDf } from '../src/system/disks.ts';

function store() {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
}

/**
 * A made-up Mac with Docker: each image's files, the images attached (by mount point), and the throwaway containers by
 * name. `stallAt` makes one command never answer (Core restarts while it waits); `wrong` lets a write and a start
 * through with the disk gone. `stale`: Docker's view keeps a path a removed container bound, so a later container that
 * binds the very same path starts with the disk gone (what a probe that reuses its names cannot tell from the truth).
 * `lagMs`: the Mac and Docker go on seeing a detached disk for that long.
 */
function mac(o: { stallAt?: string; wrong?: boolean; stale?: boolean; lagMs?: number } = {}) {
  const m = {
    mounts: new Set<string>(),
    gone: new Map<string, number>(),
    vols: new Map<string, string>(),
    files: new Map<string, Map<string, string>>(),
    containers: new Map<string, { running: boolean; source: string }>(),
    kept: new Set<string>(),
    calls: [] as string[],
  };
  const lingers = (mount: string) => !!o.lagMs && Date.now() - (m.gone.get(mount) ?? -Infinity) < o.lagMs;
  const there = (mount: string) => m.mounts.has(mount) || lingers(mount);
  const filesOf = (mount: string) => m.files.get(mount) ?? m.files.set(mount, new Map()).get(mount)!;
  const run = (cmd: 'hdiutil' | 'docker', args: string[]): Promise<string> => {
    const line = `${cmd} ${args.join(' ')}`;
    m.calls.push(line);
    if (o.stallAt && line.startsWith(o.stallAt)) return new Promise(() => {});
    const no = (why: string) => Promise.reject(new Error(why));
    if (cmd === 'hdiutil') {
      if (args[0] === 'create') {
        fs.writeFileSync(args.at(-1)!, 'image');
        const mount = `/Volumes/${args[args.indexOf('-volname') + 1]}`;
        m.vols.set(args.at(-1)!, mount);
        m.files.set(mount, new Map());
      }
      if (args[0] === 'attach') m.mounts.add(m.vols.get(args.at(-1)!)!);
      if (args[0] === 'detach') {
        m.mounts.delete(args[1]);
        m.gone.set(args[1], Date.now());
      }
      return Promise.resolve('');
    }
    const [verb] = args;
    const name = verb === 'exec' ? args[args[1] === '-d' ? 2 : 1] : args.at(-1)!;
    const c = m.containers.get(name);
    if (verb === 'run') m.containers.set(args[args.indexOf('--name') + 1], { running: true, source: /source=([^,]+)/.exec(args[args.indexOf('--mount') + 1])![1] });
    else if (verb === 'rm') {
      if (c) m.kept.add(c.source);
      m.containers.delete(name);
    } else if (verb === 'stop') c && (c.running = false);
    else if (verb === 'start') {
      if (!there(c!.source) && !o.wrong && !(o.stale && m.kept.has(c!.source))) return no('bind source path does not exist');
      c!.running = true;
    } else if (verb === 'exec') {
      if (args[1] === '-d') return Promise.resolve('');
      if (args.includes('test')) return m.mounts.has(c!.source) && filesOf(c!.source).has('answer-1') ? Promise.resolve('') : no('not seen');
      const n = /answer-(\d)/.exec(args.at(-1)!)![1];
      if (!m.mounts.has(c!.source) && !o.wrong) return no('Input/output error');
      filesOf(c!.source).set(`answer-${n}`, 'probe\n');
    }
    return Promise.resolve('');
  };
  return { m, run, there };
}

function probe(dataDir: string, s: ReturnType<typeof store>, world: ReturnType<typeof mac>, nonce: string, settleMs = 0) {
  return new DiskImageProbe({
    state: s,
    dataDir,
    run: world.run,
    exists: (p) => (p.startsWith('/Volumes/') ? world.there(p) : fs.existsSync(p)),
    read: (p) => (world.m.mounts.has(path.dirname(p)) ? (world.m.files.get(path.dirname(p))?.get(path.basename(p)) ?? null) : null),
    settleMs,
    log: () => {},
    nonce: () => nonce,
  });
}

const allPassed = { write: 'passed', detached: 'passed', reattached: 'seen', startGone: 'passed' };

test("the probe's phases survive a restart and leave no image and no container", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-probe-data-'));
  const s = store();
  // Core restarts while the probe waits on the detach with a file held open (HFS+).
  const first = mac({ stallAt: 'hdiutil detach /Volumes/ch-probe-aaa1-hfs -force' });
  const p1 = probe(dataDir, s, first, 'aaa1');
  assert.equal(p1.ask(), 'saved');
  void p1.run();
  await new Promise((r) => setTimeout(r, 20));
  const cut = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.equal(cut.phase, 'running');
  assert.deepEqual(cut.step && [cut.step.fs, cut.step.name], ['hfs', 'detach-held'], 'each step saved before it is made');
  assert.ok(fs.existsSync(imageOf(dataDir, 'aaa1', 'hfs')));
  // The next Core: a new world that answers; the cut probe is cleaned, then runs again under a new name.
  const world = mac();
  world.m.mounts = first.m.mounts;
  world.m.containers = first.m.containers;
  const p2 = probe(dataDir, s, world, 'bbb2');
  await p2.resumeAtStart();
  assert.ok(world.m.calls.includes('docker rm -f ch-probe-aaa1-hfs'));
  assert.equal(world.m.mounts.size, 0);
  assert.equal(fs.existsSync(imageOf(dataDir, 'aaa1', 'hfs')), false);
  assert.equal(s.get<ProbeRecord>(PROBE_KEY)!.phase, 'waiting for no viewing');
  assert.equal(s.get<ProbeRecord>(PROBE_KEY)!.cut, 1);
  await p2.run();
  const r = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.equal(r.phase, 'done');
  assert.deepEqual(r.answers.hfs, allPassed);
  assert.deepEqual(r.answers.apfs, allPassed);
  assert.equal(world.m.containers.size, 0, 'no container left');
  assert.equal(world.m.mounts.size, 0, 'no image attached');
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'probe')), [], 'no image left');
  assert.match(probeLines(r)[0], /^Proof: disk image Journaled HFS\+: 1 write seen on the Mac passed; 2 .* passed; 3 reattached seen; 4 .* passed$/);
  // A write that goes through with the disk gone fails the probe; the answers say why.
  const bad = mac({ wrong: true });
  const s2 = store();
  const p3 = probe(dataDir, s2, bad, 'ccc3');
  p3.ask();
  await p3.run();
  const b = s2.get<ProbeRecord>(PROBE_KEY)!;
  assert.equal(b.phase, 'failed');
  assert.equal(b.answers.hfs?.detached, 'failed');
  assert.equal(b.answers.hfs?.startGone, 'failed');
  assert.match(b.answers.hfs?.note ?? '', /a write inside went through with the disk gone/);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("the second file system's probe has names of its own: what Docker kept of the first one's disk cannot answer for it", async () => {
  // The owner's probe of 27 Nov: the same name, mount point and container for both file systems, the second one
  // seconds after the first; HFS+ refused the start with the disk gone, APFS (second) started.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-probe-data-'));
  const s = store();
  const world = mac({ stale: true });
  const p = probe(dataDir, s, world, 'ddd4');
  p.ask();
  await p.run();
  const r = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.deepEqual(r.answers.apfs, allPassed, 'the APFS start is judged on its own disk');
  assert.equal(r.phase, 'done');
  const runs = world.m.calls.filter((c) => c.startsWith('docker run'));
  assert.deepEqual(runs.map((c) => /--name (\S+)/.exec(c)![1]), ['ch-probe-ddd4-hfs', 'ch-probe-ddd4-apfs']);
  assert.ok(runs[1].includes('source=/Volumes/ch-probe-ddd4-apfs,'), 'a mount point of its own');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a start with the disk gone waits until the Mac no longer sees the disk, then settles, before it asks Docker', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-probe-data-'));
  const s = store();
  const world = mac({ lagMs: 40 });
  const p = probe(dataDir, s, world, 'eee5', 10);
  p.ask();
  await p.run();
  const r = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.equal(r.answers.hfs?.startGone, 'passed', 'not a start that raced the detach');
  assert.equal(r.answers.apfs?.startGone, 'passed');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a container that starts with the disk gone says what it found inside', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-probe-data-'));
  const s = store();
  const p = probe(dataDir, s, mac({ wrong: true }), 'fff6');
  p.ask();
  await p.run();
  const r = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.match(r.answers.apfs?.note ?? '', /the container started with the disk gone \(the disk's files were not there inside\)/);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a probe that did not pass runs again once, as a fresh phase, and the record of the one before is kept for the report', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-probe-data-'));
  // The record 0.9.315 left: no round, failed on APFS's answer 4.
  const before: ProbeRecord = { phase: 'failed', nonce: 'old1', since: 1000, answers: { hfs: allPassed as never, apfs: { write: 'passed', detached: 'passed', reattached: 'seen', startGone: 'failed', note: 'the container started with the disk gone' } } };
  const s = store();
  s.set(PROBE_KEY, before);
  const world = mac({ wrong: true });
  const p = probe(dataDir, s, world, 'ggg7');
  assert.equal(p.ask(), 'saved');
  assert.deepEqual(s.get(PROBE_PREVIOUS_KEY), before, 'kept as it was');
  const fresh = s.get<ProbeRecord>(PROBE_KEY)!;
  assert.deepEqual([fresh.phase, fresh.nonce, fresh.round], ['waiting for no viewing', 'ggg7', PROBE_ROUND]);
  assert.deepEqual(fresh.answers, {});
  await p.run();
  assert.equal(s.get<ProbeRecord>(PROBE_KEY)!.phase, 'failed');
  // Failed again: not run a third time; the record of the first run stays.
  assert.equal(p.ask(), 'already');
  assert.equal(s.get<ProbeRecord>(PROBE_KEY)!.phase, 'failed');
  assert.deepEqual(s.get(PROBE_PREVIOUS_KEY), before);
  assert.match(probePreviousLines(before).join('\n'), /^Proof: disk image, the run before \(1970-01-01T00:00:01.000Z\), APFS: .*4 started with the disk gone, refused and no folder made failed/m);
  // A probe that passed is never run again.
  const s2 = store();
  s2.set(PROBE_KEY, { phase: 'done', nonce: 'x', since: 1, answers: {} });
  assert.equal(probe(dataDir, s2, mac(), 'hhh8').ask(), 'already');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the probe passed for a file system only when its own answers 1, 2 and 4 passed; any other file system is not allowed', () => {
  const r: ProbeRecord = { phase: 'failed', nonce: 'n', since: 1, answers: { hfs: allPassed as never, apfs: { write: 'passed', detached: 'passed', reattached: 'seen', startGone: 'failed', note: 'the container started with the disk gone' } } };
  assert.equal(probePassedFor(r, 'hfs'), true);
  assert.equal(probePassedFor(r, 'apfs'), false);
  assert.equal(probePassedFor({ ...r, phase: 'running' }, 'hfs'), false, 'not before it ended');
  assert.equal(probePassedFor(null, 'hfs'), false);
  assert.deepEqual([fsKindOf('hfs'), fsKindOf('apfs'), fsKindOf('APFS'), fsKindOf('exfat'), fsKindOf(null)], ['hfs', 'apfs', 'apfs', null, null]);
  assert.deepEqual(probeRefusedWords(r), ['APFS disks: not allowed to take downloads (a container starts with the disk gone)']);
});

test("the probe's image is never taken for a library disk", async () => {
  const df = ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/disk4s2 23437770752 100 23437770652 1% /Volumes/Birch', '/dev/disk9s1 204800 100 204700 1% /Volumes/ch-probe-aaa1'].join('\n');
  assert.deepEqual(parseDf(df).map((d) => d.name), ['Birch']);
  const plist = (dict: string) => `<plist><dict>${dict}</dict></plist>`;
  const parts = await externalPartitions(async (args) =>
    args[0] === 'list'
      ? plist('<key>AllDisksAndPartitions</key><array><dict><key>DeviceIdentifier</key><string>disk4</string><key>Partitions</key><array><dict><key>DeviceIdentifier</key><string>disk4s2</string></dict></array></dict><dict><key>DeviceIdentifier</key><string>disk9</string><key>Partitions</key><array><dict><key>DeviceIdentifier</key><string>disk9s1</string></dict></array></dict></array>')
      : args[2] === 'disk9s1'
        ? plist('<key>DeviceIdentifier</key><string>disk9s1</string><key>VolumeName</key><string>ch-probe-aaa1</string><key>MountPoint</key><string>/Volumes/ch-probe-aaa1</string><key>FilesystemType</key><string>hfs</string><key>VolumeUUID</key><string>U-9</string><key>TotalSize</key><integer>204800000</integer>')
        : plist('<key>DeviceIdentifier</key><string>disk4s2</string><key>VolumeName</key><string>Birch</string><key>MountPoint</key><string>/Volumes/Birch</string><key>FilesystemType</key><string>hfs</string><key>VolumeUUID</key><string>U-4</string><key>TotalSize</key><integer>24000000000000</integer>'),
  );
  assert.deepEqual(parts.map((p) => p.name), ['Birch'], 'the probe image is left out, the real disk kept');
});

test('the built argv of hdiutil and docker (real argv, no run)', () => {
  const img = imageOf('/Users/someone/Library/Application Support/CineHarbor/data', 'n1', 'hfs');
  assert.equal(img, '/Users/someone/Library/Application Support/CineHarbor/data/probe/ch-probe-n1-hfs.dmg');
  const hfs = volumeName('n1', 'hfs');
  assert.equal(hfs, 'ch-probe-n1-hfs');
  assert.equal(volumeName('n1', 'apfs'), 'ch-probe-n1-apfs');
  assert.deepEqual(probeArgv.create(img, hfs, 'hfs'), ['create', '-size', '200m', '-fs', 'HFS+J', '-volname', 'ch-probe-n1-hfs', '-type', 'UDIF', '-ov', img]);
  assert.deepEqual(probeArgv.create(img, hfs, 'apfs').slice(3, 5), ['-fs', 'APFS']);
  assert.deepEqual(probeArgv.attach(img), ['attach', '-nobrowse', '-noautoopen', img]);
  assert.deepEqual(probeArgv.detach(hfs), ['detach', '/Volumes/ch-probe-n1-hfs', '-force']);
  assert.equal(mountOf('n1', 'apfs'), '/Volumes/ch-probe-n1-apfs');
  assert.deepEqual(probeArgv.run(hfs), ['run', '-d', '--name', 'ch-probe-n1-hfs', '--network', 'none', '--entrypoint', '/bin/sh', '--mount', 'type=bind,source=/Volumes/ch-probe-n1-hfs,target=/probe', 'lscr.io/linuxserver/qbittorrent:5.3.0', '-c', 'sleep 3600']);
  assert.deepEqual(probeArgv.write(hfs, 2), ['exec', 'ch-probe-n1-hfs', '/bin/sh', '-c', 'echo probe > /probe/answer-2']);
  assert.deepEqual(probeArgv.hold(hfs), ['exec', '-d', 'ch-probe-n1-hfs', '/bin/sh', '-c', 'exec 3>/probe/held; sleep 600']);
  assert.deepEqual(probeArgv.seen(hfs), ['exec', 'ch-probe-n1-hfs', 'test', '-e', '/probe/answer-1']);
  assert.deepEqual([probeArgv.stop(hfs), probeArgv.start(hfs), probeArgv.remove(hfs)], [['stop', '-t', '5', 'ch-probe-n1-hfs'], ['start', 'ch-probe-n1-hfs'], ['rm', '-f', 'ch-probe-n1-hfs']]);
  assert.ok(isProbeName('ch-probe-n1-apfs') && isProbeName('/Volumes/ch-probe-n1-hfs'));
});

/**
 * A made-up Mac with the engines' containers for the link probe: the disks' folders are real temp folders, and each
 * container's `exec` writes or links there. `failOn` makes a disk's link refused (as the engines' user may be).
 */
async function linkWorld(o: { failOn?: string; stallAt?: string } = {}) {
  const { LinkProbe, LINKS_KEY } = await import('../src/system/placementproof.ts');
  const s = store();
  const roots: Record<string, string> = { main: fs.mkdtempSync(path.join(os.tmpdir(), 'ch-link-main-')), 'oak-tree': fs.mkdtempSync(path.join(os.tmpdir(), 'ch-link-oak-')) };
  const host = (p: string) => p.replace(/^\/data/, roots.main).replace(/^\/disks\/oak-tree/, roots['oak-tree']);
  const calls: string[][] = [];
  let n = 0;
  const docker = (args: string[]) => {
    calls.push(args);
    if (o.stallAt && args[3] === o.stallAt) return new Promise<string>(() => {});
    if (args[3] === 'cineharbor-qbittorrent') fs.writeFileSync(host(/> '(.*)'$/.exec(args.at(-1)!)![1]), Buffer.alloc(16));
    else {
      const disk = args[5].startsWith('/data') ? 'main' : 'oak-tree';
      if (o.failOn === disk) fs.copyFileSync(host(args[5]), host(args[6])); // the engines' user may not link: a copy
      else fs.linkSync(host(args[5]), host(args[6]));
    }
    return Promise.resolve('');
  };
  const probe = new LinkProbe({ state: s, docker, user: () => '501:20', rootOf: (d) => roots[d] ?? null, makeDir: (d) => fs.mkdirSync(d, { recursive: true }), log: () => {}, nonce: () => `n${++n}` });
  return { s, probe, calls, roots, LINKS_KEY };
}

test("the link probe runs as the engines' user and on Main first; Main failing stops the stage (the real argv of docker exec -u)", async () => {
  const { probe, calls, roots } = await linkWorld();
  probe.ask('main');
  assert.equal(await probe.run('main'), 'passed');
  assert.deepEqual(calls, [
    ['exec', '-u', '501:20', 'cineharbor-qbittorrent', '/bin/sh', '-c', "head -c 1048576 /dev/zero > '/data/.cineharbor/link-probe-n1'"],
    ['exec', '-u', '501:20', 'cineharbor-sonarr', 'ln', '/data/.cineharbor/link-probe-n1', '/data/.cineharbor/link-probe-n1-sonarr'],
    ['exec', '-u', '501:20', 'cineharbor-radarr', 'ln', '/data/.cineharbor/link-probe-n1', '/data/.cineharbor/link-probe-n1-radarr'],
  ]);
  assert.deepEqual(fs.readdirSync(path.join(roots.main, '.cineharbor')), [], 'removed after');
  probe.ask('oak-tree');
  assert.equal(await probe.run('oak-tree'), 'passed');
  assert.equal(calls[3][6], "head -c 1048576 /dev/zero > '/disks/oak-tree/.cineharbor/link-probe-n2'");
  // An engine whose own user cannot link (a copy instead) fails the probe: not one inode, 1 link.
  const bad = await linkWorld({ failOn: 'main' });
  bad.probe.ask('main');
  assert.equal(await bad.probe.run('main'), 'failed');
  assert.match(bad.probe.of('main')!.why!, /not one inode/);
});

test('a probe cut by a restart leaves no file and runs again', async () => {
  const w = await linkWorld({ stallAt: 'cineharbor-radarr' });
  w.probe.ask('main');
  void w.probe.run('main');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(w.probe.of('main')!.step, 'link-radarr', 'each step saved before it is made');
  assert.equal(fs.readdirSync(path.join(w.roots.main, '.cineharbor')).length, 2, 'written and linked once when Core stops');
  // Core starts again (the same stored records).
  const { LinkProbe } = await import('../src/system/placementproof.ts');
  const again = new LinkProbe({ state: w.s, docker: async () => '', user: () => '501:20', rootOf: (d) => w.roots[d] ?? null, makeDir: () => {}, log: () => {}, nonce: () => 'fresh' });
  again.resumeAtStart();
  assert.deepEqual(fs.readdirSync(path.join(w.roots.main, '.cineharbor')), [], 'no file left');
  assert.equal(again.of('main')!.phase, 'waiting for no viewing');
  assert.equal(again.of('main')!.nonce, 'fresh');
  assert.equal(again.of('main')!.cut, 1);
});
