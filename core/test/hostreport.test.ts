import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from '../src/system/diagnostics.ts';
import { hostLines, memoryLines, runTool, safeFileName, vpnLogLines, type Run } from '../src/system/hostreport.ts';

// Made-up addresses and home folders, put together here so that no file of the repository holds text that looks like one.
const ip = (...n: number[]) => n.join('.');
const under = (...parts: string[]) => ['', ...parts].join('/');

// The report's lines about the VPN's container, memory and the engines' host: made-up logs and made-up tools.

test("the VPN container's lines: only what it did, the last forty, and a line Docker stamped long after the line's own clock says by how much", () => {
  const log = [
    '2026-11-15T12:09:11.100000000Z 2026-11-15T12:09:11Z INFO [dns] ready',
    '2026-11-15T12:09:41.200000000Z 2026-11-15T12:09:41Z INFO [healthcheck] program has been unhealthy for 6s: restarting VPN',
    '2026-11-15T12:09:41.300000000Z 2026-11-15T12:09:41Z INFO [vpn] stopping',
    '2026-11-15T12:18:03.400000000Z 2026-11-15T12:09:41Z INFO [port forwarding] removing port file /tmp/gluetun/forwarded_port',
    '2026-11-15T12:18:03.500000000Z 2026-11-15T12:18:03Z INFO [vpn] starting',
    `2026-11-15T12:18:09.000000000Z 2026-11-15T12:18:09Z INFO [ip getter] Public IP address is ${ip(185, 107, 56, 201)} (Netherlands, Amsterdam)`,
    `2026-11-15T12:18:10.000000000Z 2026-11-15T12:18:10Z INFO [wireguard] Connecting to ${ip(185, 107, 56, 77)}:51820 after restarting`,
  ];
  const text = redact(vpnLogLines(log), []);
  const lines = text.split('\n');
  assert.equal(lines.length, 5, text);
  assert.ok(!/\[dns\]|ip getter/.test(text), 'lines about anything else are left out');
  // The eight minutes and twenty-two seconds, said on the line that was written late; the others carry no mark.
  assert.match(lines[2], /removing port file.*\[!! stamped by Docker 502 s after the line's own clock\]$/);
  assert.equal(lines.filter((l) => l.includes('stamped by Docker')).length, 1);
  // Addresses as the report masks them.
  assert.match(lines[4], /Connecting to 185\.107\.x\.x:51820/);
  assert.ok(!text.includes('185.107.56.'));
  // Never more than forty; and words for a log with none of them.
  assert.equal(vpnLogLines(Array.from({ length: 90 }, (_, i) => `2026-11-15T12:00:${String(i % 60).padStart(2, '0')}Z 2026-11-15T12:00:${String(i % 60).padStart(2, '0')}Z INFO [healthcheck] healthy!`)).split('\n').length, 40);
  assert.match(vpnLogLines(['2026-11-15T12:00:00Z x INFO [dns] ready']), /^\(no line about/);
});

const MEMINFO = 'MemTotal:        8131520 kB\nMemFree:          210000 kB\nMemAvailable:    1048576 kB\nBuffers: 10 kB\nCached:          2097152 kB\nSwapTotal:       4194304 kB\nSwapFree:        1048576 kB\n';
const VMSTAT = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                               65536.\nPages active:                            131072.\nPages inactive:                           65536.\nPages wired down:                         32768.\nPages occupied by compressor:            196608.\n';
/** A Mac and a host that answer everything. */
const calm: Run = async (cmd, args) => {
  const a = args.join(' ');
  if (cmd === 'sysctl' && a === '-n hw.memsize') return '17179869184\n';
  if (cmd === 'sysctl' && a === '-n vm.swapusage') return 'total = 2048.00M  used = 1034.75M  free = 1013.25M  (encrypted)\n';
  if (cmd === 'memory_pressure') return 'The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 43%\n';
  if (cmd === 'vm_stat') return VMSTAT;
  if (cmd === 'docker' && a.startsWith('info')) return '8326676480 6\n';
  if (cmd === 'docker' && a.endsWith('/proc/meminfo')) return a.includes('cineharbor-sonarr') ? Promise.reject(new Error('docker exec failed (1): container is not running')) : MEMINFO;
  if (cmd === 'docker' && a.endsWith('/proc/pressure/memory')) return 'some avg10=12.50 avg60=3.10 avg300=0.80 total=123\nfull avg10=4.00 avg60=1.00 avg300=0.20 total=45\n';
  if (cmd === 'docker' && a.endsWith('/proc/pressure/io')) return Promise.reject(new Error('docker exec failed (1): No such file'));
  throw new Error(`unexpected ${cmd} ${a}`);
};

test("the memory of the Mac and of the engines' host, from a made-up tool: figures only, from the first engine that answers", async () => {
  const lines = await memoryLines(calm, 'darwin');
  assert.deepEqual(lines, [
    'The Mac:',
    '  memory: 16.0 GB',
    '  swap: total = 2048.00M used = 1034.75M free = 1013.25M',
    '  free (memory_pressure): 43%',
    '  pages (vm_stat): free 1.0 GB · active 2.0 GB · inactive 1.0 GB · wired 0.5 GB · compressed 3.0 GB',
    "The engines' host:",
    '  memory and processors given to it: 7.8 GB · 6 processors',
    '  as an engine sees it: MemTotal 7.8 GB · MemAvailable 1.0 GB · Cached 2.0 GB · SwapTotal 4.0 GB · SwapFree 1.0 GB',
    '  waiting for memory: some 12.50% (10 s) 3.10% (60 s) · full 4.00% (10 s) 1.00% (60 s)',
    // The host has no such file: said in plain words, not as a failure.
    '  waiting for the disk: not available on this host',
  ]);
});

test("the two waiting lines of the engines' host: a host that does not keep them says \"not available on this host\"; a question that failed for another reason still says failed", async () => {
  const withPressure = (memory: () => Promise<string> | string, io: () => Promise<string> | string): Run => async (cmd, args, limitMs) => {
    const a = args.join(' ');
    if (cmd === 'docker' && a.endsWith('/proc/pressure/memory')) return memory();
    if (cmd === 'docker' && a.endsWith('/proc/pressure/io')) return io();
    return calm(cmd, args, limitMs);
  };
  const last2 = async (run: Run) => (await memoryLines(run, 'darwin')).slice(-2);
  const no = (text: string) => () => Promise.reject(new Error(`docker exec failed (1): ${text}`));
  // The three ways a host says it has no such figures: no file, a file that cannot be read, an empty answer.
  assert.deepEqual(await last2(withPressure(no("cat: can't open '/proc/pressure/memory': No such file or directory"), no('cat: /proc/pressure/io: Operation not supported'))), ['  waiting for memory: not available on this host', '  waiting for the disk: not available on this host']);
  assert.deepEqual(await last2(withPressure(() => '', () => '\n')), ['  waiting for memory: not available on this host', '  waiting for the disk: not available on this host']);
  // The container went away between the two questions: that is a failure, and it is said as one.
  assert.deepEqual(await last2(withPressure(no('Error response from daemon: container is not running'), () => 'some avg10=0.00 avg60=0.10 avg300=0.00 total=9\n')), ['  waiting for memory: failed', '  waiting for the disk: some 0.00% (10 s) 0.10% (60 s)']);
});

test('a tool that never answers costs one line and the rest is still printed; a tool that is not on this machine says so', async () => {
  const never = new Promise<string>(() => {});
  const alive = setInterval(() => {}, 1000);
  try {
    // Docker hangs, the Mac's tools are missing (as on Linux).
    const run: Run = (cmd) => (cmd === 'docker' ? never : Promise.reject(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
    const started = Date.now();
    const lines = await memoryLines(run, 'darwin');
    assert.ok(Date.now() - started < 25_000, `took ${Date.now() - started} ms`);
    assert.equal(lines.filter((l) => l.endsWith('the tool is not on this machine')).length, 4);
    assert.equal(lines.filter((l) => l.endsWith('did not answer in 10 s')).length, 2, lines.join('\n'));
    assert.equal(lines.length, 8);
  } finally {
    clearInterval(alive);
  }
});

test('on this machine the real tools give a line each and no name or path', async () => {
  const lines = await memoryLines(runTool);
  assert.equal(lines[0], 'The Mac:');
  assert.ok(lines.length >= 7, lines.join('\n'));
  const all = lines.join('\n');
  assert.ok(!all.includes(os.homedir()) && !/\/Users\//.test(all), all);
  if (process.platform !== 'darwin') assert.equal(lines.slice(1, 5).filter((l) => l.endsWith('the tool is not on this machine')).length, 4, 'on Linux the Mac\'s lines say the tool is not here');
});

test("the host's own log folder: what is there is listed, only files ending in .log are read, only the end of a big one, and every line goes through the report's redaction", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-'));
  const dir = path.join(home, '.orbstack', 'log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'vmgr.log'), `first line\nconnect to ${ip(93, 184, 216, 34)} failed token=abcdef1234567890 path ${home}/.orbstack/run and ${under('Users', 'somebody')}/x\nlast line\n`);
  fs.writeFileSync(path.join(dir, 'gui.log'), `${'START-OF-BIG-FILE\n'}${'x'.repeat(99)}\n`.padEnd(70 * 1024, 'y') + '\nthe end of the big file\n');
  fs.writeFileSync(path.join(dir, 'state.json'), '{"not":"a log"}');
  const reports = path.join(home, 'Library', 'Logs', 'DiagnosticReports');
  fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(reports, 'OrbStack Helper_2026-11-12-065012_Somebodys-Mac-mini.crash'), 'secret contents');
  fs.writeFileSync(path.join(reports, 'Finder_2026-11-12-065012_Somebodys-Mac-mini.crash'), 'x');
  const lines = await hostLines({ home, run: async () => '28.1.1 · OrbStack · 6 processors · 6 containers running\n', clean: (t) => redact(t, []) });
  const text = lines.join('\n');
  assert.match(text, /^docker info: 28\.1\.1 · OrbStack · 6 processors · 6 containers running \(\d+ ms\)$/m);
  assert.match(text, /^ {2}state\.json {2}15 bytes/m);
  assert.ok(!text.includes('a log"'), 'a file that is not a log is listed, not read');
  assert.match(text, /--- vmgr\.log \(its last 150 lines\)\nfirst line\nconnect to 93\.184\.x\.x failed token=\[secret\] path ~\/\.orbstack\/run and \/Users\/\[user\]\/x\nlast line/);
  assert.ok(text.includes('the end of the big file') && !text.includes('START-OF-BIG-FILE'), 'only the end of a big file is read');
  assert.match(text, /^ {2}OrbStack Helper_2026-11-12-065012\.crash {2}\d{4}-/m);
  assert.ok(!text.includes('Somebodys') && !text.includes('secret contents') && !text.includes('Finder') && !text.includes(home), text.slice(0, 400));
  assert.equal(safeFileName('OrbStack_2026-11-12-065012_A-Name.diag'), 'OrbStack_2026-11-12-065012.diag');
});

test("no log folder, and a Docker that does not answer: each says so in its place and nothing fails", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-none-'));
  const lines = await hostLines({ home, run: () => Promise.reject(Object.assign(new Error('docker info timed out after 10000 ms'), {})) });
  const text = lines.join('\n');
  assert.match(text, /^docker info: did not answer in 10 s/m);
  assert.match(text, /log folder \(~\/\.orbstack\/log\):\n {2}not there/);
  assert.match(text, /names and dates only\):\n {2}the folder is not there/);
});

test("hostile lines in the host's own log: no user's name, computer's name, IPv6 or hardware address, bearer token, serial or network name is printed; crash files by what crashed and when", async () => {
  const { maskPrivate, crashName } = await import('../src/system/hostreport.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-hostile-'));
  fs.mkdirSync(path.join(home, '.orbstack', 'log'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'Logs', 'DiagnosticReports'), { recursive: true });
  const hostile = [
    `time="2026-11-15T12:09:41Z" msg="mount" path="${under('Users', 'Dana Levi')}/Movies"`,
    `machine user home=${under('home', 'danalevi')} shell=/bin/zsh`,
    'mdns: announcing Danas-Mac-mini.local',
    'net: gateway fe80::1c2d:3eff:fe4f:5a6b%en0 mac=a4:83:e7:12:34:56',
    'net: public 2a02:14f:1f2:9d00:1c2d:3eff:fe4f:5a6b',
    'wifi ssid="Levi-Home-5G"',
    'hw serial C02ZK1ABCDEF',
    'auth: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
    'net: public 203.0.113.77 ok at 12:18:03',
    'login user=danalevi@example.org',
  ];
  fs.writeFileSync(path.join(home, '.orbstack', 'log', 'vmgr.log'), hostile.join('\n') + '\n');
  fs.writeFileSync(path.join(home, 'Library', 'Logs', 'DiagnosticReports', 'OrbStack Helper_Danas-Mac-mini.diag'), 'x');
  fs.writeFileSync(path.join(home, 'Library', 'Logs', 'DiagnosticReports', 'OrbStack_2026-11-15-120000_Danas-Mac-mini.crash'), 'x');
  const text = (await hostLines({ home, run: async () => 'v · os · 4 processors · 6 containers running', clean: (t) => redact(t, []) })).join('\n');
  for (const [what, re] of Object.entries({
    "a home folder's name with a space": /Dana|Levi\/Movies/,
    'the user name under /home': /danalevi/,
    "the computer's name": /Danas|Mac-mini/,
    'an IPv6 address': /fe80::|2a02:14f|1c2d:3eff/,
    'a hardware address': /a4:83:e7/,
    "the network's name": /Levi-Home/,
    'a serial': /C02ZK1ABCDEF/,
    'a bearer token': /abcdefghijklmnop/,
    'the e-mail': /example\.org/,
    'a whole public IPv4 address': /203\.0\.113\.77/,
  })) assert.doesNotMatch(text, re, what);
  // What is kept: the times, the words, where the masks stand.
  assert.match(text, /path="\/Users\/\[user\]\/Movies"/);
  assert.match(text, /home=\/home\/\[user\] shell=\/bin\/zsh/);
  assert.match(text, /gateway \[ipv6\] mac=\[hardware address\]/);
  assert.match(text, /ok at 12:18:03/);
  assert.match(text, /time="2026-11-15T12:09:41Z"/);
  assert.match(text, /^ {2}OrbStack Helper\.diag {2}\d{4}-/m);
  assert.match(text, /^ {2}OrbStack_2026-11-15-120000\.crash {2}\d{4}-/m);
  assert.equal(crashName('OrbStack Helper_2026-11-12-065012_A-Name.crash'), 'OrbStack Helper_2026-11-12-065012.crash');
  assert.equal(maskPrivate('at 12:09:41 and 2026-11-15T12:09:41.123Z stay', '/nowhere'), 'at 12:09:41 and 2026-11-15T12:09:41.123Z stay');
  // The VPN's lines: an IPv6 address of the forwarded port's gateway is masked too, and the gap is still marked.
  const vpn = redact(vpnLogLines(['2026-11-15T12:18:03.1Z 2026-11-15T12:09:41Z INFO [port forwarding] gateway external address is 2a02:14f:1f2:9d00::7 and 198.51.100.23']), []);
  assert.doesNotMatch(vpn, /2a02:14f|198\.51\.100\.23/);
  assert.match(vpn, /!! stamped by Docker 502 s after/);
  assert.match(vpn, /^2026-11-15T12:18:03\.1Z 2026-11-15T12:09:41Z INFO/);
});

// ---------- The night of Nov 16: what is busy inside the host, and the host's own warnings ----------

test("the engines' host section names each engine's processor share and memory, counts the containers that are not CineHarbor's without naming them, and says so when docker does not answer", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-stats-'));
  const stats = ['cineharbor-qbittorrent\t312.40%\t1.2GiB / 7.7GiB\t15.60%', 'cineharbor-gluetun\t0.80%\t38MiB / 7.7GiB\t0.48%', 'somebodys-own-project\t2.00%\t100MiB / 7.7GiB\t1.27%'].join('\n');
  const asked: { args: string[]; limitMs: number }[] = [];
  const run: Run = async (_cmd, args, limitMs) => (asked.push({ args, limitMs }), args[0] === 'stats' ? stats : 'v · os · 4 processors · 3 containers running');
  const text = (await hostLines({ home, run })).join('\n');
  assert.match(text, /^ {2}qbittorrent {2}processor 312\.40% {2}memory 1\.2GiB \/ 7\.7GiB \(15\.60%\)$/m);
  assert.match(text, /^ {2}gluetun {2}processor 0\.80% {2}memory 38MiB \/ 7\.7GiB \(0\.48%\)$/m);
  assert.match(text, /^ {2}and 1 container that is not CineHarbor's$/m);
  assert.doesNotMatch(text, /somebodys/);
  const s = asked.find((a) => a.args[0] === 'stats')!;
  assert.ok(s.args.includes('--no-stream'));
  assert.equal(s.limitMs, 10_000);
  // The busiest first: it is what the reader looks for.
  assert.ok(text.indexOf('qbittorrent  processor') < text.indexOf('gluetun  processor'));

  const silent = (await hostLines({ home, run: () => Promise.reject(new Error('docker stats timed out after 10000 ms')) })).join('\n');
  assert.match(silent, /Each container now[^\n]*:\n {2}did not answer in 10 s/);
});

test("the two docker questions of the host's section go out side by side: a docker that hangs costs the section one wait, not two", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-side-'));
  let out = 0;
  let most = 0;
  const run: Run = async (cmd) => {
    if (cmd !== 'docker') return '';
    most = Math.max(most, ++out);
    await new Promise((r) => setTimeout(r, 30));
    out--;
    return '';
  };
  await hostLines({ home, run });
  assert.equal(most, 2);
});

test("the host's own log: its last 40 lines that are warnings or errors come first, from further back than the plain tail reaches, and masked like the rest", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-warn-'));
  const dir = path.join(home, '.orbstack', 'log');
  fs.mkdirSync(dir, { recursive: true });
  const line = (i: number, level: string, msg: string) => `time="2026-11-16T02:${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z" level=${level} msg="${msg}"`;
  const lines: string[] = [];
  for (let i = 0; i < 45; i++) lines.push(line(i, i % 2 ? 'warning' : 'error', `early trouble ${i} at ${under('Users', 'somebody')}/x`));
  // More plain lines after them than the plain tail shows.
  for (let i = 0; i < 400; i++) lines.push(line(45 + i, 'info', `calm ${i}`));
  lines.push(line(500, 'warning', 'stacks sampled'));
  fs.writeFileSync(path.join(dir, 'vmgr.log'), lines.join('\n') + '\n');
  const text = (await hostLines({ home, run: async () => '', clean: (t) => redact(t, []) })).join('\n');
  const part = /--- vmgr\.log \(its last 40 lines that are warnings or errors\)\n([\s\S]*?)\n\n--- vmgr\.log \(its last 150 lines\)/.exec(text)?.[1] ?? '';
  const got = part.split('\n');
  assert.equal(got.length, 40, part.slice(0, 300));
  assert.ok(got.every((l) => /level=(warning|error)/.test(l)));
  assert.match(got[39], /stacks sampled/);
  assert.match(got[0], /early trouble 6 at \/Users\/\[user\]\/x/, 'the 40 newest of the 46, and no name of a user');
  assert.doesNotMatch(text, /somebody/);
  // A log with no such line says so in one line.
  fs.writeFileSync(path.join(dir, 'vmgr.log'), line(1, 'info', 'calm') + '\n');
  assert.match((await hostLines({ home, run: async () => '' })).join('\n'), /--- vmgr\.log \(its last 40 lines that are warnings or errors\)\n\(none in its last 512 KB\)/);
});

test("the host's own log names no disk and no container that is not CineHarbor's: in the warnings and in the plain tail a disk's name under /Volumes and another container's name are replaced, CineHarbor's own containers stay", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-names-'));
  const dir = path.join(home, '.orbstack', 'log');
  fs.mkdirSync(dir, { recursive: true });
  const vol = (name: string) => ['', 'Volumes', name].join('/');
  fs.writeFileSync(
    path.join(dir, 'vmgr.log'),
    [
      `time="2026-11-16T02:25:03Z" level=warning msg="slow mount" path="${vol('Somebodys Films')}/CineHarbor/Movies"`,
      `time="2026-11-16T02:25:04Z" level=error msg="container died" container=somebodys-own-project`,
      `time="2026-11-16T02:25:05Z" level=warning msg="stats" name="/another-thing" share=${vol('Backup 2')}`,
      `time="2026-11-16T02:25:06Z" level=warning msg="restart" container=cineharbor-gluetun`,
      `time="2026-11-16T02:25:07Z" level=info msg="plain line" container_name: "third-thing" at ${vol('Plain')}/x`,
    ].join('\n') + '\n',
  );
  const text = (await hostLines({ home, run: async () => '', clean: (t) => redact(t, []) })).join('\n');
  for (const [what, re] of Object.entries({ "a disk's name": /Somebodys Films|Backup 2|Volumes\/Plain/, "another container's name": /somebodys-own-project|another-thing|third-thing/ })) assert.doesNotMatch(text, re, what);
  assert.match(text, /path="\/Volumes\/\[disk\]\/CineHarbor\/Movies"/);
  assert.match(text, /container=\[another container\]/);
  assert.match(text, /container=cineharbor-gluetun/, "CineHarbor's own containers are named");
  assert.match(text, /level=warning msg="stats"/, 'the words and the levels stay');
});

test("the host's section begins with the host's silent stretches as Core kept them", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-silent-'));
  const run = async () => 'v · os · 4 processors · 6 containers running';
  const kept = ["The host's silent stretches (the last 10):", '  2026-11-16 02:02–02:06 UTC (4 min)'];
  const lines = await hostLines({ home, run, silent: () => kept });
  assert.deepEqual(lines.slice(0, 3), [...kept, '']);
  assert.match(lines[3], /^docker info:/);
  // Nobody keeps them (not a Mac, or a test): the section says so instead of an empty place.
  assert.equal((await hostLines({ home, run }))[0], "The host's silent stretches: not kept in this run of Core");
});

test("then come Core's restarts of the host, and the host's own lines kept with them pass through the report's redaction", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-restarts-'));
  const run = async () => 'v · os · 4 processors · 6 containers running';
  const restarts = ["Restarts of the engines' host by Core (the last 20; at most 3 in 6 hours, 30 minutes apart):", '  2026-11-18 10:00 UTC — silent since 09:55 UTC — back, 95 s in all', `    the host's own log: VM hang seen from ${ip(93, 184, 216, 34)} in ${under('Users', 'someone', 'x')}`];
  const lines = await hostLines({ home, run, silent: () => ['kept'], restarts: () => restarts, clean: (t) => redact(t, []) });
  assert.deepEqual(lines.slice(2, 4), restarts.slice(0, 2));
  assert.doesNotMatch(lines[4], /216\.34|someone/);
  assert.match(lines[4], /the host's own log: VM hang/);
});

test("the version of the host's own program is said, also when docker does not answer", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-version-'));
  // docker hangs; the Mac's own tool that reads the program's version answers.
  const run = async (cmd: string) => {
    if (cmd === 'defaults') return '2.0.4\n';
    throw new Error('docker info timed out after 10000 ms');
  };
  const text = (await hostLines({ home, run })).join('\n');
  assert.match(text, /^docker info: did not answer in 10 s.*\nOrbStack's version: 2\.0\.4$/m);
  // The tool is missing (not a Mac), or says something that is no version: said so, never printed as it came.
  const none = (await hostLines({ home, run: async (cmd: string) => (cmd === 'defaults' ? 'The domain/default pair does not exist\n' : 'v · os · 4 processors · 1 containers running') })).join('\n');
  assert.match(none, /^OrbStack's version: not known$/m);
});

test("a crash report of CineHarbor's menu bar icon says what ended it in macOS's fixed words only (1 December 2026: the icon died at once)", async () => {
  const { crashWhy } = await import('../src/system/hostreport.ts');
  const ips = `{"app_name":"CineHarborMenu"}\n{"exception":{"type":"EXC_CRASH","signal":"SIGKILL"},"termination":{"namespace":"CODESIGNING","indicator":"Invalid Page","byProc":"exc handler"},"procPath":"${under('Users', 'somebody', 'Applications', 'x')}"}`;
  assert.equal(crashWhy(ips), 'EXC_CRASH · SIGKILL · CODESIGNING · Invalid Page');
  assert.equal(crashWhy('Exception Type:  EXC_BAD_ACCESS (SIGSEGV)\nTermination Reason: Namespace SIGNAL, Code 11'), 'EXC_BAD_ACCESS · SIGSEGV · SIGNAL');
  assert.equal(crashWhy('nothing here'), 'not said');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-icon-'));
  const reports = path.join(home, 'Library', 'Logs', 'DiagnosticReports');
  fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(reports, 'CineHarborMenu-2026-12-01-085040.ips'), ips);
  const text = (await hostLines({ home, run: async () => 'x\n', clean: (t) => redact(t, []) })).join('\n');
  assert.match(text, /menu bar icon \(what ended it\):\n {2}CineHarborMenu_2026-12-01-085040\.ips {2}\d{4}-\S+ \S+ {2}EXC_CRASH · SIGKILL · CODESIGNING · Invalid Page/);
  assert.ok(!text.includes('somebody'), 'never the path inside');
});

test("the menu bar icon's signature is checked by codesign for both copies, with the path an argument and the home folder masked", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-sign-'));
  fs.mkdirSync(path.join(home, 'Applications', 'CineHarbor Menu.app'), { recursive: true });
  const asked: string[][] = [];
  const run = async (cmd: string, args: string[]) => {
    asked.push([cmd, ...args]);
    if (cmd === '/bin/sh') return `${args[3]}: a sealed resource is missing or invalid\nexit 1\nSignature=adhoc\n`;
    return 'x\n';
  };
  const text = (await hostLines({ home, run, clean: (t) => redact(t, []) })).join('\n');
  assert.match(text, /signature, as codesign checks it[^\n]*\n {2}in place:\n {4}~\/Applications\/CineHarbor Menu\.app: a sealed resource is missing or invalid\n {4}exit 1\n {4}Signature=adhoc\n {2}the version's: not there/);
  const sh = asked.find((a) => a[0] === '/bin/sh')!;
  assert.ok(!sh[2].includes(home), 'the path is never inside the command');
  assert.ok(!text.includes(home));
});

test("with Docker Desktop chosen, the host's section reads Docker Desktop's version, its own log folder and its crash reports", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-hostreport-dd-'));
  const vm = path.join(home, 'Library', 'Containers', 'com.docker.docker', 'Data', 'log', 'vm');
  fs.mkdirSync(vm, { recursive: true });
  fs.writeFileSync(path.join(vm, 'console.log'), '[ 100.1] NETDEV WATCHDOG: eth0: transmit queue 0 timed out 5100 ms\n');
  const reports = path.join(home, 'Library', 'Logs', 'DiagnosticReports');
  fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(reports, 'com.docker.backend-2026-12-01-120000.ips'), '{}');
  fs.writeFileSync(path.join(reports, 'OrbStack Helper-2026-12-01-120000.ips'), '{}');
  const asked: string[][] = [];
  const run = async (cmd: string, args: string[]) => {
    asked.push([cmd, ...args]);
    return cmd === 'defaults' ? '4.38.0\n' : 'v · Docker Desktop · 4 processors · 6 containers running';
  };
  const text = (await hostLines({ home, run, host: 'docker-desktop' })).join('\n');
  assert.match(text, /^Docker Desktop's version: 4\.38\.0\nThe chosen engines' host: Docker Desktop$/m);
  assert.doesNotMatch(text, /compared/);
  assert.ok(asked.some((a) => a[0] === 'defaults' && a[2] === '/Applications/Docker.app/Contents/Info'));
  assert.match(text, /Docker Desktop's own log folder \(~\/Library\/Containers\/com\.docker\.docker\/Data\/log\/vm\):\n {2}console\.log/);
  assert.match(text, /NETDEV WATCHDOG/);
  assert.match(text, /name Docker Desktop \(names and dates only\):\n {2}com\.docker\.backend/);
  assert.doesNotMatch(text, /OrbStack Helper/);
});
