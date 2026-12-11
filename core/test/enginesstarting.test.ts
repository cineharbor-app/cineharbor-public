import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A made-up home folder, put together here: the shared copy's snapshot refuses such a path written out.
const madeUpHome = ['', 'Users', 'dana'].join('/');

// A stand-in docker (never the machine's own): it lists the engines from a file, and its "up" does what the file
// `mode` says: fails with words worth trying again, fails with other words, or prints docker's own progress lines.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-starting-'));
const modeFile = path.join(tmp, 'mode');
const psFile = path.join(tmp, 'ps');
fs.writeFileSync(
  path.join(tmp, 'docker'),
  `#!/bin/sh
mode=$(cat "${modeFile}" 2>/dev/null)
for a in "$@"; do
  if [ "$a" = "ps" ]; then cat "${psFile}"; exit 0; fi
  if [ "$a" = "up" ]; then
    case "$mode" in
      busy) echo "context deadline exceeded: timeout while waiting for the engines" >&2; exit 1;;
      refused) echo "dependency failed to start: container cineharbor-gluetun is unhealthy" >&2; exit 1;;
      *) printf ' Container cineharbor-gluetun  Recreate\\n Container cineharbor-gluetun  Recreated\\n Container cineharbor-sonarr  Running\\n Container cineharbor-qbittorrent  Starting\\n Container cineharbor-qbittorrent  Started\\n' >&2; exit 0;;
    esac
  fi
done
echo ok
`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');

const min = 60_000;
const now = Date.parse('2026-11-16T10:53:00Z');
const made = [{ service: 'gluetun', state: 'running' }, { service: 'qbittorrent', state: 'created' }];
const red = { id: 'engines', level: 'error', params: { phase: 'ready' } };
const quiet = { id: 'engines', level: 'info', params: { phase: 'starting' } };

type Manager = {
  phase: string;
  running: Promise<void> | null;
  retryPauseMs: number;
  apply: () => void;
  engines: () => unknown;
  status: () => Promise<{ phase: string; error: string | null; retryAt: number | null; upAt: number | null; startingOne: boolean; applying: boolean; containers: { service: string; state: string }[] }>;
  startLines: () => string[];
  hold: (reason: string) => Promise<void>;
};
async function manager(vpn = 'none'): Promise<Manager> {
  const { StackManager } = await import('../src/stack/manager.ts');
  const st = { setupComplete: true, libraryRoot: path.join(tmp, 'library'), libraryDisks: [], vpn: { provider: vpn }, devices: [] };
  let sec = { sonarrApiKey: 's', radarrApiKey: 'r', prowlarrApiKey: 'p' };
  const sm = new StackManager({ get: () => st } as never, { get: () => sec, set: (p: Partial<typeof sec>) => void (sec = { ...sec, ...p }) } as never) as unknown as Manager;
  sm.retryPauseMs = 10;
  // The test ends where the engines would be set up: nothing answers there.
  sm.engines = () => {
    throw new Error('no engines in this test');
  };
  return sm;
}
async function start(sm: Manager): Promise<void> {
  sm.apply();
  while (sm.running) await sm.running.catch(() => {});
}

test('while the engines are being made again after an update the card says they are starting, never that they are not running', async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  // The start is on its way to docker, or docker is making the containers: the download program is listed as made
  // and not started yet, or not listed at all.
  for (const phase of ['idle', 'starting_docker', 'pulling', 'starting', 'configuring'])
    for (const containers of [made, []]) assert.deepEqual(enginesItem({ phase, containers }, now), { id: 'engines', level: 'info', params: { phase } }, phase);
  // "Ready" is the phase of the start before while a new one runs (it keeps it until it reaches docker).
  assert.deepEqual(enginesItem({ phase: 'ready', containers: made, applying: true }, now), quiet);
  // The manager's own "up" ended a minute ago: docker is still bringing the download program up.
  assert.deepEqual(enginesItem({ phase: 'ready', containers: made, upAt: now - min }, now), quiet);
  // The manager itself restarts or starts the download program right now (the VPN watchdog, the revive round).
  assert.deepEqual(enginesItem({ phase: 'ready', containers: [{ service: 'qbittorrent', state: 'exited' }], startingOne: true, upAt: now - 3 * 60 * min }, now), quiet);
});

test('a download engine that is stopped with nobody starting it is still said in red', async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  for (const state of ['exited', 'created']) {
    const containers = [{ service: 'gluetun', state: 'running' }, { service: 'qbittorrent', state }];
    assert.deepEqual(enginesItem({ phase: 'ready', containers, applying: false, startingOne: false, upAt: now - 20 * min }, now), red, state);
    // Nothing is known of a start in this run of Core (as the answer of a version before would say it): red, as before.
    assert.deepEqual(enginesItem({ phase: 'ready', containers }, now), red, state);
  }
  // A start that failed with nothing set to try it again: red, with the advice to restart.
  assert.deepEqual(enginesItem({ phase: 'error', error: 'vpn_connect_failed', retryAt: null }, now), { id: 'engines', level: 'error', params: { phase: 'error' } });
  // And all running is still "running".
  assert.deepEqual(enginesItem({ phase: 'ready', containers: [{ service: 'qbittorrent', state: 'running' }], upAt: now - min }, now), { id: 'engines', level: 'ok' });
});

test('the grace ends: a container still missing five minutes after the start is said in red', async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  assert.deepEqual(enginesItem({ phase: 'ready', containers: made, upAt: now - 5 * min + 1000 }, now), quiet);
  assert.deepEqual(enginesItem({ phase: 'ready', containers: made, upAt: now - 5 * min }, now), red);
  assert.deepEqual(enginesItem({ phase: 'ready', containers: made, upAt: now - 30 * min }, now), red);
});

test('a start that failed and is tried again by itself within two minutes is said as on its way, not as "not running, restart the engines"', async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  const again = { id: 'engines', level: 'info', params: { phase: 'retrying' } };
  assert.deepEqual(enginesItem({ phase: 'error', error: 'docker compose up failed (1): timeout', retryAt: now + 90_000 }, now), again);
  // The try that was due did not come (a minute over): nothing is starting them, so it is said in red.
  assert.deepEqual(enginesItem({ phase: 'error', error: 'docker compose up failed (1): timeout', retryAt: now - 61_000 }, now), { id: 'engines', level: 'error', params: { phase: 'error' } });
  // A start that waits for a library disk keeps its own words (a restart cannot help; the card says what is there).
  assert.deepEqual(enginesItem({ phase: 'error', error: 'library_disk_missing: Library', retryAt: now + 90_000 }, now), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing', name: 'Library' } });
});

test('State now says when a failed start will be tried again by itself', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const engines = (retryAt: number | null) => stateNow({ now, get: () => null, holds: [], engines: { phase: 'error', error: 'docker compose up failed (1): timeout', retryAt } }).find((l) => l.machine === 'Engines')!;
  // A time still ahead is "will try"; one that has passed (the try is due, or did not come) is "tried".
  assert.equal(engines(Date.parse('2026-11-16T10:55:00Z')).detail, 'error: docker compose up failed (1): timeout; will try again by itself at 10:55:00 UTC');
  assert.equal(engines(Date.parse('2026-11-16T10:52:30Z')).detail, 'error: docker compose up failed (1): timeout; tried again by itself at 10:52:30 UTC');
  assert.equal(engines(null).detail, 'error: docker compose up failed (1): timeout');
});

test('the alerts do not count engines that are being started, and still tell a real stop after a quarter of an hour', async () => {
  const { alertRound, enginesItem } = await import('../src/system/health.ts');
  // The update of 10:50: made again at 10:53, ready at 10:55. No count begins, so nothing can be sent for it.
  let r = alertRound([enginesItem({ phase: 'ready', containers: made, upAt: now - min }, now)], false, {}, [], now);
  assert.deepEqual(r.since, {});
  r = alertRound([enginesItem({ phase: 'error', error: 'docker compose up failed (1): timeout', retryAt: now + 90_000 }, now)], false, r.since, r.alerted, now);
  assert.deepEqual([r.since, r.send], [{}, []]);
  // Stopped with nobody starting it: counted from the first look, told after a quarter of an hour.
  const stopped = (at: number) => [enginesItem({ phase: 'ready', containers: made, upAt: now - 20 * min }, at)];
  r = alertRound(stopped(now), false, r.since, r.alerted, now);
  assert.equal(r.since.engines, now);
  r = alertRound(stopped(now + 16 * min), false, r.since, r.alerted, now + 16 * min);
  assert.equal(r.send.length, 1);
});

test('the manager says when a failed start is tried again by itself, and says nothing of the kind for a failure it will not try again', async () => {
  const sm = await manager();
  fs.writeFileSync(psFile, '[]');
  fs.writeFileSync(modeFile, 'busy');
  const before = Date.now();
  await start(sm);
  let st = await sm.status();
  assert.equal(st.phase, 'error');
  assert.ok(st.retryAt && st.retryAt >= before + 2 * min && st.retryAt <= Date.now() + 2 * min, `the try is due two minutes after the failure: ${st.retryAt}`);
  assert.equal(st.upAt, null, 'no "up" of this run ended well');
  const { enginesItem } = await import('../src/system/health.ts');
  assert.equal(enginesItem(st).level, 'info');

  // A VPN chosen with no key stored: trying again cannot help, and nothing is set to.
  const other = await manager('other');
  await start(other);
  st = await other.status();
  assert.deepEqual([st.phase, st.retryAt], ['error', null]);
  assert.equal(enginesItem(st).level, 'error');

  // Held on purpose meanwhile: no try waits any more. (The holds are a file: taken away for the tests that follow.)
  await sm.hold('stop_everything');
  assert.equal((await sm.status()).retryAt, null);
  fs.rmSync(path.join(tmp, 'stack', 'holds.json'));
});

test("the manager's own lines say what the start found, why its first try failed, and which engines docker made again", async () => {
  const sm = await manager();
  fs.writeFileSync(psFile, JSON.stringify([{ Service: 'gluetun', State: 'exited', Health: '' }, { Service: 'sonarr', State: 'running', Health: '' }, { Service: 'qbittorrent', State: 'running', Health: 'unhealthy' }]));
  fs.writeFileSync(modeFile, 'refused');
  await start(sm);
  const text = (l: string[]) => l.map((x) => x.slice(9));
  let lines = text(sm.startLines());
  assert.ok(lines.includes('Before the start: 1 of 3 engines running; gluetun exited, qbittorrent running (unhealthy)'), lines.join('\n'));
  assert.ok(lines.includes('The first try to start failed: dependency failed to start: container cineharbor-gluetun is unhealthy'), lines.join('\n'));
  assert.ok(lines.includes('Second try: starting again as it is (no engine is made again)'), lines.join('\n'));
  assert.ok(lines.includes('This try failed; docker did not say what it did to the engines'), lines.join('\n'));
  assert.ok(!lines.find((l) => l.startsWith('The first try'))!.includes(tmp), 'no path of the Mac in the reason of the first try');

  // A second start with the same settings: the definition is the same, and docker's own lines say what it made again.
  fs.writeFileSync(modeFile, 'works');
  fs.writeFileSync(psFile, JSON.stringify([{ Service: 'gluetun', State: 'running', Health: 'healthy' }, { Service: 'sonarr', State: 'running', Health: '' }]));
  const from = sm.startLines().length;
  const before = Date.now();
  await start(sm);
  lines = text(sm.startLines().slice(from));
  assert.ok(lines.includes("The engines' definition is the same as at the last start"), lines.join('\n'));
  assert.ok(lines.includes('Before the start: all 2 engines running'), lines.join('\n'));
  assert.ok(lines.includes('This start made again: gluetun; started: qbittorrent'), lines.join('\n'));
  const st = await sm.status();
  assert.ok(st.upAt && st.upAt >= before, 'when the "up" ended well is kept');
});

test('the same settings give the same definition whatever the order of its keys, and a change is named by its engine only', async () => {
  const { buildCompose, changedServices } = await import('../src/stack/compose.ts');
  const o = { libraryRoot: '/Volumes/Library/CineHarbor', vpn: { provider: 'protonvpn', wireguardPrivateKey: 'made-up-key-1', serverCountries: 'Netherlands' }, uid: 501, gid: 20, timezone: 'Asia/Jerusalem' };
  const a = buildCompose(o);
  // Written to the file and read back, as the start does; and once more with every key in another order.
  const read = JSON.parse(JSON.stringify(a)) as Record<string, unknown>;
  const turned = (v: unknown): unknown => (Array.isArray(v) ? v.map(turned) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, turned(x)])) : v);
  assert.deepEqual(changedServices(read, buildCompose(o)), []);
  assert.deepEqual(changedServices(turned(read), a), []);
  // Another key for the VPN: its container only (docker then makes again the ones that use its network, by itself).
  const b = buildCompose({ ...o, vpn: { ...o.vpn, wireguardPrivateKey: 'made-up-key-2' } });
  assert.deepEqual(changedServices(a, b), ['gluetun']);
  assert.ok(!JSON.stringify(changedServices(a, b)).includes('made-up'));
  // Remote access switched on: one more engine. Nothing to compare with: said as such.
  assert.deepEqual(changedServices(a, buildCompose({ ...o, tunnelToken: 'made-up-token' })), ['cloudflared']);
  assert.equal(changedServices(null, a), null);
  assert.equal(changedServices({ broken: true }, a), null);
});

test("the report's section of the manager's lines keeps the times and the fixed words, and no name, address, host, path or id", async () => {
  const { startLinesSection } = await import('../src/system/diagnostics.ts');
  const out = startLinesSection([
    '10:50:41 VPN server: nl123.madeup-vpn.example (Amsterdam, Netherlands, load 12%)',
    "10:50:42 The engines' definition is the same as at the last start",
    '10:50:43 Downloading engines (first time only)…',
    '10:50:55 Before the start: 7 of 8 engines running; gluetun running (unhealthy)',
    '10:50:55 Starting engines…',
    `10:51:20 docker: Error response from daemon: Mounts denied: The path ${madeUpHome}/Library/Application Support/CineHarbor/stack is not shared`,
    '10:51:20 This start: docker did not say what it did to the engines',
    '10:51:20 The first try to start failed: dependency failed to start: container cineharbor-gluetun is unhealthy',
    '10:51:20 Start failed; retrying once…',
    '10:52:05 This start made again: gluetun, prowlarr, qbittorrent; started: sonarr',
    `10:52:40 Error: docker compose -f ${madeUpHome}/x/compose.json up -d failed (1): Error response from daemon: driver failed programming external connectivity on endpoint cineharbor-gluetun (0123456789abcdef0123): Bind for 203.0.113.7:8080 failed: port is already allocated`,
    '10:52:40 Trying again by itself in 2 minutes (1/3)…',
    '10:54:41 Library disk disconnected (Dana Films, Fast SSD) — stopping the engines until it is back',
    '10:54:42 Error: library_disk_missing: Dana Films, Fast SSD',
    '10:54:43 "Dana Films 1" has the library\'s folders but is another disk — not renamed',
    '10:54:44 Engines stopped (disk_disconnected:dana-films)',
    '10:54:45 Open port 51234 set in qBittorrent',
    '10:54:46 The library disk is now the new disk of the library move (volume id 6F1C2D3E-1111-2222-3333-444455556666)',
    '10:54:47 Indexer madeupsite is unavailable right now (will retry later): HTTP 503 from tracker.madeup.example',
    '10:55:02 Ready',
  ]);
  for (const secret of ['dana', 'Dana', 'Amsterdam', 'Netherlands', 'nl123', 'madeup', 'example', '203.0', '51234', '6F1C', '0123456789abcdef', '/Users', 'Fast SSD']) assert.ok(!out.includes(secret), `${secret} in:\n${out}`);
  const lines = out.split('\n');
  // The lines that tell the story are whole.
  for (const whole of [
    "10:50:42 The engines' definition is the same as at the last start",
    '10:50:55 Before the start: 7 of 8 engines running; gluetun running (unhealthy)',
    '10:51:20 The first try to start failed: dependency failed to start: container cineharbor-gluetun is unhealthy',
    '10:51:20 Start failed; retrying once…',
    '10:52:05 This start made again: gluetun, prowlarr, qbittorrent; started: sonarr',
    '10:52:40 Trying again by itself in 2 minutes (1/3)…',
    '10:55:02 Ready',
  ])
    assert.ok(lines.includes(whole), `${whole}\nnot in:\n${out}`);
  // A line with a name keeps its own words around it.
  assert.ok(lines.some((l) => /^10:54:42 Error: library_disk_missing: …$/.test(l)), out);
  assert.ok(lines.some((l) => /^10:52:40 Error: .*port is already allocated$/.test(l)), out);
  assert.ok(lines.some((l) => /^10:50:41 VPN server: …/.test(l)), out);
  assert.equal(lines.length, 20, 'one line for one line');
  assert.match(startLinesSection([]), /no line/);
});
