// The engines' host (OrbStack on the owner's Mac) stalls about once a day: a processor stops answering while a new
// process is set up inside a container. Every `docker exec` Core runs, and every health check Docker runs, starts
// one. The VPN's line was the busiest caller: its open port read with `docker exec … cat` at every look (the badge on
// every open page asks every 30 seconds, Home once a minute, the alerts and the watchdog every 5 minutes), and its
// address asked from inside with `wget` every 10 minutes, and at every look while the container was unwell. These
// tests keep what those calls learn, read without starting a program inside the container.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-fewerexecs-'));
const calls = path.join(tmp, 'calls');
const files = path.join(tmp, 'gluetun');
const health = path.join(tmp, 'health');
const noCp = path.join(tmp, 'no-cp');
fs.mkdirSync(files);
// A stand-in docker: every command written down. `cp` answers the file as a tar stream, as docker does.
fs.writeFileSync(
  path.join(tmp, 'docker'),
  `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  inspect*) cat "${health}" 2>/dev/null || echo healthy ;;
  "cp cineharbor-gluetun:/tmp/gluetun/"*) [ -e "${noCp}" ] && { echo "Error: Could not find the file" >&2; exit 1; }
    F=$(echo "$2" | sed 's|.*/||'); [ -e "${files}/$F" ] || { echo "Error: Could not find the file" >&2; exit 1; }
    tar -c -C "${files}" "$F" ;;
  exec*cat*forwarded_port*) cat "${files}/forwarded_port" ;;
  exec*wget*) echo "{\\"ip\\":\\"$(cat "${files}/ip" 2>/dev/null || echo 10.9.9.9)\\",\\"country\\":\\"NO\\"}" ;;
  *) echo ok ;;
esac
`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-fewerexecs-data-'));
const { StackManager } = await import('../src/stack/manager.ts');
const { oneFileFromTar } = await import('../src/stack/docker.ts');
const { execLines, healthChecksLine, noteExec, resetExecCount } = await import('../src/stack/execcount.ts');

type SM = { vpnStatus: () => Promise<{ connected: boolean; ip?: string; country?: string; forwardedPort?: number | null }>; now: () => number };
const manager = () => new StackManager({ get: () => ({ vpn: { provider: 'other', otherProvider: 'protonvpn' } }) } as never, { get: () => ({}) } as never) as unknown as SM;
const lines = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);
const execs = () => lines().filter((l) => l.startsWith('exec')).length;
const reset = (o: { port?: string; ip?: string; health?: string } = {}) => {
  for (const f of [calls, noCp, health, path.join(files, 'forwarded_port'), path.join(files, 'ip')]) fs.rmSync(f, { force: true });
  if (o.port !== undefined) fs.writeFileSync(path.join(files, 'forwarded_port'), o.port);
  if (o.ip !== undefined) fs.writeFileSync(path.join(files, 'ip'), o.ip);
  if (o.health) fs.writeFileSync(health, o.health);
};

test("the VPN's open port is read from its container's file without starting a program inside it", async () => {
  reset({ port: '51413\n', ip: '10.1.2.3' });
  const sm = manager();
  const v = await sm.vpnStatus();
  assert.equal(v.connected, true);
  assert.equal(v.forwardedPort, 51413);
  // The first look asks the country once (from inside): only that one, never the port.
  assert.equal(lines().filter((l) => l.startsWith('exec') && l.includes('forwarded_port')).length, 0, lines().join('\n'));
  reset({ port: '51413\n', ip: '10.1.2.3' });
  for (let i = 0; i < 5; i++) assert.equal((await sm.vpnStatus()).forwardedPort, 51413);
  assert.equal(execs(), 0, `five looks started programs inside the VPN's container:\n${lines().join('\n')}`);
});

test("the VPN's address is asked from inside only when the address in its file changed: the country stays known meanwhile", async () => {
  reset({ ip: '10.1.2.3' });
  const sm = manager();
  let t = Date.now();
  sm.now = () => t;
  const first = await sm.vpnStatus();
  assert.deepEqual([first.ip, first.country], ['10.1.2.3', 'NO']);
  assert.equal(execs(), 1, 'the first look asks once');
  // An hour on, the file still says the same address: no question inside, the same address and country.
  t += 3_600_000;
  const later = await sm.vpnStatus();
  assert.deepEqual([later.ip, later.country], ['10.1.2.3', 'NO']);
  assert.equal(execs(), 1, 'asked again although the address had not changed');
  // The VPN connected again elsewhere: the file says so, and the country is asked again.
  fs.writeFileSync(path.join(files, 'ip'), '10.7.7.7');
  const moved = await sm.vpnStatus();
  assert.equal(moved.ip, '10.7.7.7');
  assert.equal(execs(), 2);
});

test("an address file the VPN's container could not give says nothing: the address is asked from inside as before, every ten minutes", async () => {
  reset({ port: '51413' });
  const sm = manager();
  let t = Date.now();
  sm.now = () => t;
  assert.equal((await sm.vpnStatus()).ip, '10.9.9.9');
  t += 5 * 60_000;
  await sm.vpnStatus();
  assert.equal(execs(), 1, 'within ten minutes the address is kept');
  t += 6 * 60_000;
  await sm.vpnStatus();
  assert.equal(execs(), 2);
});

test('a port file docker could not give is a failed read (rule 6): the port is not known, and a port read a moment ago stands in', async () => {
  reset({ port: '51413', ip: '10.1.2.3' });
  const sm = manager();
  assert.equal((await sm.vpnStatus()).forwardedPort, 51413);
  fs.writeFileSync(noCp, '');
  assert.equal((await sm.vpnStatus()).forwardedPort, 51413, 'the port read a moment ago');
  const fresh = manager();
  assert.equal((await fresh.vpnStatus()).forwardedPort, undefined, 'never read: not known, not "no port"');
});

test("with the VPN's container unwell, the double check from inside runs at most once a minute", async () => {
  reset({ health: 'unhealthy' });
  const sm = manager();
  let t = Date.now();
  sm.now = () => t;
  assert.equal((await sm.vpnStatus()).connected, true, 'the address answered: connected by lookup');
  for (let i = 0; i < 3; i++) {
    t += 15_000;
    await sm.vpnStatus();
  }
  assert.equal(execs(), 1, `the badge's looks each asked inside:\n${lines().join('\n')}`);
  t += 61_000;
  await sm.vpnStatus();
  assert.equal(execs(), 2);
});

test('a tar stream of one file gives its text; anything else is no file', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'tar-'));
  fs.writeFileSync(path.join(dir, 'forwarded_port'), '51413\n');
  const tar = execTar(dir, 'forwarded_port');
  assert.equal(oneFileFromTar(tar), '51413\n');
  assert.equal(oneFileFromTar(''), null);
  assert.equal(oneFileFromTar('Error: Could not find the file'), null);
  assert.equal(oneFileFromTar(tar.slice(0, 515)), null, 'cut short');
});
function execTar(dir: string, name: string): string {
  return execFileSync('tar', ['-c', '-C', dir, name]).toString();
}
import { execFileSync } from 'node:child_process';

test('the report counts the programs started inside the engines in the last hour, by container and program, and says how often the VPN checks its own health', () => {
  const t0 = Date.parse('2026-11-27T10:00:00Z');
  resetExecCount(t0 - 2 * 3_600_000);
  noteExec(['exec', 'cineharbor-gluetun', 'wget', '-qO-', 'https://ipinfo.io/json'], t0 - 90 * 60_000);
  noteExec(['exec', '-e', 'HB_COOKIE=secret', 'cineharbor-prowlarr', 'sh', '-c', 'curl …'], t0 - 10 * 60_000);
  noteExec(['exec', '-u', '501:20', 'cineharbor-qbittorrent', '/bin/sh', '-c', 'x'], t0 - 5 * 60_000);
  noteExec(['exec', 'cineharbor-qbittorrent', 'test', '-e', '/Users/someone/x'], t0 - 60_000);
  noteExec(['compose', '-f', 'x', 'ps'], t0);
  noteExec(['cp', 'cineharbor-gluetun:/tmp/gluetun/ip', '-'], t0);
  const [hour, day] = execLines(t0);
  assert.match(hour, /last hour: 3 \(/);
  assert.match(hour, /prowlarr sh 1/);
  assert.match(hour, /qbittorrent sh 1 · qbittorrent test 1|qbittorrent sh 1/);
  assert.match(day, /since Core started \(2\.0 h ago\): 4, about 2 an hour/);
  assert.doesNotMatch(hour + day, /secret|someone|curl/, 'only the container and the program');
  assert.match(healthChecksLine({ services: { gluetun: {} } }), /every 5 s \(about 720 an hour\), the image's own/);
  assert.match(healthChecksLine({ services: { gluetun: { healthcheck: { interval: '2m' } } } }), /every 2 min \(about 30 an hour\)$/);
  assert.match(healthChecksLine({ services: {} }), /no VPN container/);
});

test("the report's processor section starts one program inside each engine for its busiest programs and what they read, not two or three", async () => {
  const { engineLook } = await import('../src/system/diagnostics.ts');
  const asked: string[][] = [];
  const out = ['Mem: 1K used', '  PID USER  PR NI VIRT RES SHR S %CPU %MEM TIME+ COMMAND', '  142 abc 20 0 1 1 1 S 38.0 3.7 12:00.00 qbittorrent-nox', '@@reads@@', '1024 sh', '2147483648 qbittorrent-nox'].join('\n');
  const look = await engineLook('qbittorrent', async (args) => (asked.push(args), out));
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].slice(0, 3), ['exec', '--privileged', 'cineharbor-qbittorrent']);
  assert.equal(look.top.length, 1);
  assert.deepEqual(look.reads, ['qbittorrent-nox 2.0 GB', 'sh 0.0 GB']);
  // Extended rights refused: once more without them, still one program a time.
  asked.length = 0;
  const plain = await engineLook('gluetun', async (args) => (asked.push(args), args.includes('--privileged') ? Promise.reject(new Error('refused')) : args.join(' ').includes('rchar') ? out : out.split('@@reads@@')[0]), { reads: false });
  assert.equal(asked.length, 2);
  assert.equal(plain.top.length, 1);
  assert.deepEqual(plain.reads, []);
  assert.ok(!asked[1].join(' ').includes('rchar'), 'the VPN container is not asked what its programs read');
});
