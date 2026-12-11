import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A stand-in docker (never the machine's own). It writes every call into `calls`. Each "compose up" takes the next
// line of `plan` ("ok", or "fail:" and docker's words). "inspect" of a container's name answers from `names/<id>`
// (no such file: docker does not know it); "inspect" of the VPN's container answers `vpnstate`. "compose ps" prints `ps`;
// "ps -a" (what a making-again left behind) prints `leftovers`; "info" takes a moment while the file `slowinfo` is there.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-secondtry-'));
const f = (name: string) => path.join(tmp, name);
fs.writeFileSync(
  f('docker'),
  `#!/bin/sh
echo "$*" >> "${f('calls')}"
last=""; for a in "$@"; do last="$a"; done
case "$1" in
  info) if [ -f "${f('slowinfo')}" ]; then sleep 0.4; fi;;
  ps) cat "${f('leftovers')}" 2>/dev/null; exit 0;;
  inspect)
    if [ "$last" = "cineharbor-gluetun" ]; then cat "${f('vpnstate')}" 2>/dev/null || exit 1; exit 0; fi
    cat "${f('names')}/$last" 2>/dev/null || exit 1; exit 0;;
  compose)
    for a in "$@"; do
      if [ "$a" = "ps" ]; then cat "${f('ps')}"; exit 0; fi
      if [ "$a" = "up" ]; then
        n=$(cat "${f('count')}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${f('count')}"
        line=$(sed -n "\${n}p" "${f('plan')}")
        case "$line" in fail:*) echo "\${line#fail:}" >&2; exit 1;; *) exit 0;; esac
      fi
    done;;
esac
echo ok
`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = f('docker');
process.env.CINEHARBOR_DATA_DIR = f('data');

const STUCK = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const OTHER = 'ffeeddccbbaaffeeddccbbaaffeeddccbbaaffeeddccbbaaffeeddccbbaaffee';
const stuckWords = (id: string) => ` Container cineharbor-qbittorrent Error response from daemon: cannot stop container: ${id}: tried to kill container, but did not receive an exit event`;
const NO_VPN = ' Container cineharbor-gluetun Error dependency gluetun failed to start';

type Manager = {
  phase: string;
  error: string | null;
  running: Promise<void> | null;
  retryPauseMs: number;
  quickRetryMs: number;
  retryAfterMs: number;
  autoRetries: number;
  retryAt: number | null;
  statusOver: (v: { dockerRunning: boolean; containers: never[] }) => { phase: string; error: string | null; applying: boolean; retryAt: number | null };
  missingDisks: () => string[];
  stop: () => Promise<void>;
  hold: (reason: string) => Promise<void>;
  release: (reason: string) => Promise<void>;
  recreateAllNext: boolean;
  apply: (o?: { recreateAll?: boolean }) => void;
  engines: () => unknown;
  status: () => Promise<{ phase: string; error: string | null; retryAt: number | null }>;
  startLines: () => string[];
};
async function manager({ key = 'made-up-key', library = f('library') } = {}): Promise<Manager> {
  const { StackManager } = await import('../src/stack/manager.ts');
  const st = { setupComplete: true, libraryRoot: library, libraryDisks: [], vpn: { provider: 'other', otherProvider: 'protonvpn' }, devices: [] };
  let sec = { sonarrApiKey: 's', radarrApiKey: 'r', prowlarrApiKey: 'p', wireguardPrivateKey: key };
  const sm = new StackManager({ get: () => st } as never, { get: () => sec, set: (p: Partial<typeof sec>) => void (sec = { ...sec, ...p }) } as never) as unknown as Manager;
  sm.retryPauseMs = 10;
  sm.quickRetryMs = 10;
  // The test ends where the engines would be set up: nothing answers there.
  sm.engines = () => {
    throw new Error('no engines in this test');
  };
  return sm;
}
async function ended(sm: Manager): Promise<void> {
  while (sm.running) await sm.running.catch(() => {});
}
async function start(sm: Manager, plan: string[], o?: { recreateAll?: boolean }): Promise<{ ups: string[]; removed: string[]; lines: string[] }> {
  fs.writeFileSync(f('plan'), plan.join('\n') + '\n');
  sm.apply(o);
  while (sm.running) await sm.running.catch(() => {});
  const calls = fs.readFileSync(f('calls'), 'utf8').split('\n').filter(Boolean);
  return {
    // Each "up" without the file's path and the fixed flags: what is left says what was made again.
    ups: calls.filter((c) => / up -d /.test(c)).map((c) => c.replace(/^.* up -d /, '').replace(/--wait --wait-timeout \d+ ?/, '').trim()),
    removed: calls.filter((c) => c.startsWith('rm ')).map((c) => c.replace(/^rm -f /, '')),
    lines: sm.startLines().map((l) => l.slice(9)),
  };
}
beforeEach(() => {
  for (const name of ['calls', 'count', 'plan', 'vpnstate', 'leftovers', 'slowinfo']) fs.rmSync(f(name), { force: true });
  fs.rmSync(path.join(tmp, 'stack', 'holds.json'), { force: true });
  fs.rmSync(f('names'), { recursive: true, force: true });
  fs.mkdirSync(f('names'));
  fs.writeFileSync(f('ps'), '[]');
});

test('a VPN container that would not start is made again with the engines that share its network, and the other engines keep running', async () => {
  const sm = await manager();
  const r = await start(sm, [`fail:${NO_VPN}`, 'ok', 'ok']);
  // The second try names the VPN's container and the three that use its network; then one plain "up" for the rest.
  assert.deepEqual(r.ups, ['--remove-orphans', '--force-recreate flaresolverr gluetun prowlarr qbittorrent', '--remove-orphans'], r.ups.join(' | '));
  assert.deepEqual(r.removed, [], 'nothing is removed by hand');
  assert.ok(r.lines.includes('Second try: making again only gluetun and the engines that use the same network (flaresolverr, prowlarr, qbittorrent); the other engines are left as they are'), r.lines.join('\n'));
  assert.ok(!r.ups.some((u) => /sonarr|radarr|bazarr/.test(u)));
});

test('a first try that failed for any other reason is tried once more as it is: no engine is made again for it', async () => {
  const sm = await manager();
  const r = await start(sm, ['fail: Error response from daemon: something passing', 'ok']);
  assert.deepEqual(r.ups, ['--remove-orphans', '--remove-orphans']);
  assert.ok(r.lines.includes('Second try: starting again as it is (no engine is made again)'), r.lines.join('\n'));
});

test('an engine docker lists as dead after the first try is made again alone', async () => {
  const sm = await manager();
  fs.writeFileSync(f('ps'), JSON.stringify([{ Service: 'sonarr', State: 'dead', Health: '' }, { Service: 'gluetun', State: 'running', Health: 'healthy' }, { Service: 'qbittorrent', State: 'created', Health: '' }]));
  const r = await start(sm, ['fail: Error response from daemon: container is marked for removal and cannot be started', 'ok', 'ok']);
  assert.deepEqual(r.ups, ['--remove-orphans', '--force-recreate sonarr', '--remove-orphans'], r.ups.join(' | '));
});

test('a container docker could not stop at the first try is removed and made again by name with the engines beside it; the VPN\'s container and the others are left', async () => {
  const sm = await manager();
  fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
  const r = await start(sm, [`fail:${stuckWords(STUCK)}`, 'ok', 'ok']);
  assert.deepEqual(r.removed, [STUCK]);
  // Not a plain start after a removal: what a making-again left half done is not known to be mended by one.
  assert.deepEqual(r.ups, ['--remove-orphans', '--force-recreate flaresolverr prowlarr qbittorrent', '--remove-orphans'], r.ups.join(' | '));
  assert.ok(r.lines.includes('Second try: removed the container docker could not stop (qbittorrent); making again only qbittorrent and the engines that use the same network (flaresolverr, prowlarr); the other engines are left as they are'), r.lines.join('\n'));
  assert.ok(!r.ups.some((u) => /gluetun|sonarr|radarr|bazarr/.test(u)));
});

test('a download program docker could not stop in the second try is removed and the start is tried again within seconds', async () => {
  // Nov 16: the VPN's container would not start; making it again failed on the download program, which docker could not stop.
  const sm = await manager();
  fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
  const began = Date.now();
  const r = await start(sm, [`fail:${NO_VPN}`, `fail: Container cineharbor-prowlarr Recreate ${stuckWords(STUCK)}`, 'ok', 'ok']);
  assert.deepEqual(r.removed, [STUCK]);
  // After the removal: the download program and the two beside it by name (not the VPN's container, made again a minute before), then all.
  assert.deepEqual(r.ups, ['--remove-orphans', '--force-recreate flaresolverr gluetun prowlarr qbittorrent', '--force-recreate flaresolverr prowlarr qbittorrent', '--remove-orphans'], r.ups.join(' | '));
  // The first try waits five minutes for the engines, every further one two: a start has an end (about 13 minutes at most).
  const waits = fs.readFileSync(f('calls'), 'utf8').split('\n').filter((c) => / up -d /.test(c)).map((c) => /--wait-timeout (\d+)/.exec(c)![1]);
  assert.deepEqual(waits, ['300', '120', '120', '120']);
  assert.ok(r.lines.includes('This try failed after docker made again: prowlarr'), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /left every engine as it was/.test(l)), 'never "left as it was" after a try that failed');
  assert.ok(r.lines.includes('The second try failed on a container docker could not stop (qbittorrent): removed, trying once more in 15 seconds'), r.lines.join('\n'));
  // The start went on to setting the engines up (where this test ends): it did not stop at "error, again in two minutes".
  assert.match(sm.error ?? '', /no engines in this test/);
  assert.ok(Date.now() - began < 20_000);
});

test('the quick try after a stuck container happens once per start: a third failure ends the start', async () => {
  const sm = await manager();
  fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
  const r = await start(sm, [`fail:${NO_VPN}`, `fail:${stuckWords(STUCK)}`, `fail:${stuckWords(STUCK)}`, 'ok']);
  assert.equal(r.ups.length, 3, 'three tries and no more');
  assert.deepEqual(r.removed, [STUCK], 'removed once');
  assert.equal(sm.phase, 'error');
  assert.match(sm.error ?? '', /cannot stop container/);
});

test("a container docker named that is not CineHarbor's is never removed, and neither is one whose name docker did not say", async () => {
  const sm = await manager();
  fs.writeFileSync(path.join(f('names'), OTHER), '/somebody-elses-database\n');
  // OTHER is another program's container; STUCK has no answer from inspect (could not find out means do not).
  let r = await start(sm, [`fail:${stuckWords(OTHER)}`, `fail:${stuckWords(STUCK)}`, 'ok']);
  assert.deepEqual(r.removed, []);
  assert.equal(r.ups.length, 2, 'nothing was removed, so there is no quick third try');
  assert.equal(sm.phase, 'error');
  assert.ok(r.lines.some((l) => l.startsWith("Not removed: a container docker named is not one of CineHarbor's")), r.lines.join('\n'));
  // The same with every engine made again (the owner's own button): still only CineHarbor's own.
  fs.rmSync(f('calls'));
  fs.rmSync(f('count'));
  r = await start(await manager(), [`fail:${stuckWords(OTHER)}`, 'ok'], { recreateAll: true });
  assert.deepEqual(r.removed, []);
});

test('every engine is made again only behind the owner\'s own "Restart & reconfigure engines" and at the last try by itself', async () => {
  // The owner's button: a first failure is followed by making everything again, as it always was.
  let r = await start(await manager(), [`fail:${NO_VPN}`, 'ok'], { recreateAll: true });
  assert.deepEqual(r.ups, ['--remove-orphans', '--remove-orphans --force-recreate']);
  assert.ok(r.lines.includes('Second try: making every engine again (asked by the owner, or the last try by itself)'), r.lines.join('\n'));
  // Used up by that start: the next one, by itself, makes again only what failed.
  for (const name of ['calls', 'count']) fs.rmSync(f(name));
  const sm = await manager();
  r = await start(sm, [`fail:${NO_VPN}`, 'ok', 'ok']);
  assert.ok(!r.ups.includes('--remove-orphans --force-recreate'));
  // The third of the tries that follow a failure by themselves is marked so by the retry (read here as the start reads it).
  for (const name of ['calls', 'count']) fs.rmSync(f(name));
  sm.recreateAllNext = true;
  r = await start(sm, [`fail:${NO_VPN}`, 'ok']);
  assert.deepEqual(r.ups, ['--remove-orphans', '--remove-orphans --force-recreate']);
  assert.equal(sm.recreateAllNext, false);
});

test("the VPN's container found stopped or unhealthy before the start is written down, and nothing is done about it there", async () => {
  const sm = await manager();
  fs.writeFileSync(f('vpnstate'), 'exited \n');
  let r = await start(sm, ['ok']);
  assert.ok(r.lines.includes("Before the start: the VPN's container was found stopped (exited)"), r.lines.join('\n'));
  assert.deepEqual(r.ups, ['--remove-orphans'], 'one plain start, as always');
  fs.writeFileSync(f('vpnstate'), 'running unhealthy\n');
  r = await start(sm, ['ok']);
  assert.ok(r.lines.includes("Before the start: the VPN's container was found unhealthy"));
  fs.writeFileSync(f('vpnstate'), 'running healthy\n');
  const from = sm.startLines().length;
  r = await start(sm, ['ok']);
  assert.ok(!sm.startLines().slice(from).some((l) => /VPN's container was found/.test(l)));
});

test('whether an engine is only busy is read from the error\'s own words: the command repeated in it is not read', async () => {
  const { transientEngineError } = await import('../src/stack/manager.ts');
  const cmd = 'docker compose -f /x/compose.json up -d --remove-orphans --wait --wait-timeout 300 failed (1): ';
  assert.equal(transientEngineError(new Error(`${cmd}dependency failed to start: container cineharbor-gluetun is unhealthy`)), false);
  assert.equal(transientEngineError(new Error(`${cmd}context deadline exceeded: timeout while waiting`)), true);
  assert.equal(transientEngineError(new Error('docker compose up -d --remove-orphans timed out after 30 minutes')), true);
  assert.equal(transientEngineError(new Error('fetch failed')), true);
  assert.equal(transientEngineError(new Error('vpn_connect_failed')), false);

});

test('a start that failed for a reason nobody has to mend is tried again by itself in two minutes, three times at most, the last one making everything again', async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  const sm = await manager();
  sm.retryAfterMs = 400;
  // Words that are not "busy" and not the owner's to mend (on Nov 16: a container docker could not stop).
  const words = 'fail: Error response from daemon: something that is not on the list';
  await start(sm, Array(20).fill(words));
  // The first start failed (two tries of its own): the next one waits, and Home says so in grey.
  let st = await sm.status();
  assert.equal(st.phase, 'error');
  assert.ok(st.retryAt, 'a try by itself waits');
  assert.deepEqual(enginesItem(st), { id: 'engines', level: 'info', params: { phase: 'retrying' } });
  // Three tries by themselves follow, and then no more.
  const ups = () => fs.readFileSync(f('calls'), 'utf8').split('\n').filter((c) => / up -d /.test(c)).map((c) => c.replace(/^.* up -d /, '').replace(/--wait --wait-timeout \d+ ?/, '').trim());
  for (let i = 0; i < 400 && (ups().length < 8 || sm.running); i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 600));
  const plain = ['--remove-orphans', '--remove-orphans'];
  assert.deepEqual(ups(), [...plain, ...plain, ...plain, '--remove-orphans', '--remove-orphans --force-recreate'], 'four starts, the last one making everything again');
  st = await sm.status();
  assert.deepEqual([st.phase, st.retryAt], ['error', null]);
  assert.deepEqual(enginesItem(st), { id: 'engines', level: 'error', params: { phase: 'error' } }, 'after the third try: red');
  const tries = sm.startLines().filter((l) => /Trying again by itself/.test(l)).map((l) => l.slice(9));
  assert.deepEqual(tries, ['Trying again by itself in 2 minutes (1/3)…', 'Trying again by itself in 2 minutes (2/3)…', 'Trying again by itself in 2 minutes (3/3)…']);
});

test("a start that failed for a lasting reason (the VPN's key, the library disk) is not tried again by itself and says what to do", async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  const { startWorthTryingAgain, LASTING_START_ERRORS } = await import('../src/stack/manager.ts');
  // The VPN chosen with no key stored: only the owner can mend it. The error keeps its name, which the screens put into words.
  const noKey = await manager({ key: '' });
  noKey.retryAfterMs = 50;
  await start(noKey, ['ok']);
  await new Promise((r) => setTimeout(r, 200));
  let st = await noKey.status();
  assert.deepEqual([st.phase, st.error, st.retryAt], ['error', 'vpn_missing_key', null]);
  assert.equal(enginesItem(st).level, 'error');
  assert.ok(!noKey.startLines().some((l) => /Trying again by itself/.test(l)));
  // The library disk away: its own check every minute, with its own line; not the two-minute tries.
  const noDisk = await manager({ library: '/Volumes/Made Up Disk/CineHarbor' });
  await start(noDisk, ['ok']);
  st = await noDisk.status();
  assert.deepEqual([st.phase, st.retryAt], ['error', null]);
  assert.match(st.error ?? '', /^library_disk_missing: Made Up Disk$/);
  assert.deepEqual(enginesItem(st), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing', name: 'Made Up Disk' } });
  assert.ok(noDisk.startLines().some((l) => /Waiting for the library disk to be connected — checking again every minute/.test(l)));
  // The disk-away alert reads which disks the start waits for (system/diskaway.ts).
  assert.deepEqual(noDisk.missingDisks(), ['Made Up Disk']);
  assert.deepEqual(noKey.missingDisks(), []);

  // The list, whole: each of these is the owner's to mend; anything else is tried.
  assert.deepEqual(LASTING_START_ERRORS.map((r) => r.source), ['^library_not_set$', '^vpn_missing_key$', '^vpn_connect_failed$', '^library_disk_(missing|changed|unknown)\\b', '^docker_not_found$', '^host_requires_macos$', '^host_install_timeout$', '^host_moving$']);
  for (const lasting of ['library_not_set', 'vpn_missing_key', 'vpn_connect_failed', 'library_disk_missing: A', 'library_disk_changed: A', 'library_disk_unknown: A', 'docker_not_found', 'host_requires_macos', 'host_install_timeout', 'host_moving'])
    assert.equal(startWorthTryingAgain(new Error(lasting)), false, lasting);
  const cmd = 'docker compose -f /x/compose.json up -d --remove-orphans --wait --wait-timeout 300 failed (1): ';
  for (const passing of [
    `${cmd}Error response from daemon: cannot stop container: abc: tried to kill container, but did not receive an exit event`,
    `${cmd}dependency gluetun failed to start`,
    // The Mac offline and an image not there yet: it comes back with the network.
    'docker compose -f /x/compose.json pull --quiet failed (1): dial tcp: lookup registry-1.docker.io: no such host',
    'docker_start_timeout',
    'HTTP 400 from Sonarr',
    'no engines in this test',
  ])
    assert.equal(startWorthTryingAgain(new Error(passing)), true, passing);
});

test("the report's section keeps the second try's lines whole", async () => {
  const { startLinesSection } = await import('../src/system/diagnostics.ts');
  const lines = [
    '10:50:46 Second try: making again only gluetun and the engines that use the same network (flaresolverr, prowlarr, qbittorrent); the other engines are left as they are',
    '10:50:46 Second try: starting again as it is (no engine is made again)',
    '10:50:46 Second try: removed the container docker could not stop (qbittorrent); making again only qbittorrent and the engines that use the same network (flaresolverr, prowlarr); the other engines are left as they are',
    '10:50:46 This try failed before docker made or started any engine',
    '10:50:46 This try failed after docker made again: prowlarr; started: sonarr',
    '10:50:46 This try failed; docker did not say what it did to the engines',
    '10:51:10 Removed what a making-again that broke off left behind: qbittorrent',
    '10:51:10 What a making-again that broke off may have left behind could not be listed: nothing of it is removed',
    '10:51:12 The start ended there: the engines are held',
    '10:50:46 Second try: making every engine again (asked by the owner, or the last try by itself)',
    '10:51:53 The second try failed on a container docker could not stop (qbittorrent): removed, trying once more in 15 seconds',
    "10:50:45 Before the start: the VPN's container was found stopped (exited)",
    "10:50:45 Before the start: the VPN's container was found unhealthy",
    "10:51:53 Not removed: a container docker named is not one of CineHarbor's, or docker did not say whose it is",
  ];
  assert.deepEqual(startLinesSection(lines).split('\n'), lines);
  // A number after the word "port" is a port, however short; counts and the line's time stay.
  const out = startLinesSection(['10:52:40 docker: Bind for 0.0.0.0:80 failed: port 80 and 443 are already allocated on [::]:8443, 7 of 8 engines running (1/3)']);
  assert.equal(out, '10:52:40 docker: Bind for … failed: port … and … are already allocated on … 7 of 8 engines running (1/3)');
});

test('from the moment a try begins the engines are never said in red: by itself, from Self-heal, and from the owner\'s button', async () => {
  const { enginesItem, comingUp } = await import('../src/system/health.ts');
  const sm = await manager();
  sm.retryAfterMs = 300;
  const words = 'fail: Error response from daemon: something that is not on the list';
  await start(sm, [words, words, 'ok']);
  // Docker answers slowly from here on: the next start stays in `error` for that long before it moves on.
  fs.writeFileSync(f('slowinfo'), '');
  const look = () => sm.statusOver({ dockerRunning: true, containers: [] });
  const seen: string[] = [];
  const watch = async (until: () => boolean) => {
    for (let i = 0; i < 2000 && !until(); i++) {
      const st = look();
      const item = enginesItem(st);
      const said = `${st.phase}/${st.applying ? 'applying' : '-'}/${item.level}:${String(item.params?.phase)}`;
      if (seen.at(-1) !== said) seen.push(said);
      assert.notEqual(item.level, 'error', seen.join(' -> '));
      assert.equal(comingUp(st), true, `Home's list would say "down": ${seen.join(' -> ')}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  // The try by itself: waiting, begun (still `error`, a start running), then on its way.
  await watch(() => look().phase === 'pulling' || look().phase === 'starting' || look().phase === 'configuring');
  assert.deepEqual(seen.slice(0, 2), ['error/-/info:retrying', 'error/applying/info:retrying'], seen.join(' -> '));
  while (sm.running) await sm.running.catch(() => {});

  // From `error` with no try waiting (red, rightly): Self-heal's start, and the owner's button.
  for (const o of [undefined, { recreateAll: true }]) {
    assert.equal(sm.phase, 'error', 'the start ended where the engines would be set up');
    sm.autoRetries = 3;
    sm.retryAt = null;
    assert.equal(enginesItem(look()).level, 'error');
    fs.writeFileSync(f('plan'), 'ok\n');
    fs.rmSync(f('count'), { force: true });
    seen.length = 0;
    sm.apply(o);
    await watch(() => !['error'].includes(look().phase));
    assert.deepEqual(seen, ['error/applying/info:retrying'], seen.join(' -> '));
    await ended(sm);
  }
});

test("a start that waits for a library disk keeps its own line while its check runs again", async () => {
  const { enginesItem } = await import('../src/system/health.ts');
  const sm = await manager({ library: '/Volumes/Made Up Disk/CineHarbor' });
  await start(sm, ['ok']);
  fs.writeFileSync(f('slowinfo'), '');
  sm.apply();
  const st = sm.statusOver({ dockerRunning: true, containers: [] });
  assert.deepEqual([st.phase, st.applying], ['error', true]);
  assert.deepEqual(enginesItem(st), { id: 'engines', level: 'error', params: { phase: 'error', disk: 'library_disk_missing', name: 'Made Up Disk' } });
  while (sm.running) await sm.running.catch(() => {});
});

test('what a making-again that broke off left behind is removed before the next step: only this project\'s, of the passing name\'s exact shape, for one of its own engines', async () => {
  const sm = await manager();
  fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
  const id = (c: string) => c.repeat(64);
  fs.writeFileSync(
    f('leftovers'),
    [
      `${id('1')} a1b2c3d4e5f6_cineharbor-qbittorrent cineharbor`, // ours, the shape: removed
      `${id('2')} a1b2c3d4e5f6_cineharbor-qbittorrent somebodyelse`, // another project's label
      `${id('3')} cineharbor-sonarr cineharbor`, // an engine under its own name
      `${id('4')} a1b2c3d4e5f6_cineharbor-helper cineharbor`, // not one of the project's engines
      `${id('5')} a1b2c3_cineharbor-prowlarr cineharbor`, // not 12 hex
      `${id('6')} a1b2c3d4e5f6_cineharbor-prowlarr-1 cineharbor`, // more after the name
      `${id('7')} xa1b2c3d4e5f6_cineharbor-prowlarr cineharbor`, // more before it
    ].join('\n') + '\n',
  );
  let r = await start(sm, [`fail:${stuckWords(STUCK)}`, 'ok', 'ok']);
  assert.deepEqual(r.removed, [STUCK, id('1')]);
  assert.ok(r.lines.includes('Removed what a making-again that broke off left behind: qbittorrent'), r.lines.join('\n'));
  const calls = fs.readFileSync(f('calls'), 'utf8').split('\n');
  assert.ok(calls.findIndex((c) => c.startsWith(`rm -f ${id('1')}`)) < calls.findIndex((c) => /--force-recreate/.test(c)), 'before the making-again');
  assert.ok(calls.some((c) => c.startsWith('ps -a --filter label=com.docker.compose.project=cineharbor ')));

  // An answer that is not a list of containers, and no answer: nothing of it is removed, and a line says so.
  for (const odd of ['Cannot connect to the Docker daemon\n', `${id('1')} a1b2c3d4e5f6_cineharbor-qbittorrent\n`]) {
    for (const name of ['calls', 'count']) fs.rmSync(f(name));
    fs.writeFileSync(f('leftovers'), odd);
    r = await start(await manager(), [`fail:${stuckWords(STUCK)}`, 'ok', 'ok']);
    assert.deepEqual(r.removed, [STUCK], odd);
    assert.ok(r.lines.includes('What a making-again that broke off may have left behind could not be listed: nothing of it is removed'), r.lines.join('\n'));
  }
  // Without a removal the question is not asked at all.
  for (const name of ['calls', 'count']) fs.rmSync(f(name));
  await start(await manager(), [`fail:${NO_VPN}`, 'ok', 'ok']);
  assert.ok(!fs.readFileSync(f('calls'), 'utf8').split('\n').some((c) => c.startsWith('ps -a')));
});

test("only a container whose name is exactly one of the project's own engines is removed, and only an id docker named after its words", async () => {
  for (const name of ['/cineharbor-helper', '/cineharbor-evil', '/notcineharbor-qbittorrent', '/cineharbor-qbittorrent-1', '/cineharbor-constructor', '/x/cineharbor-qbittorrent']) {
    for (const file of ['calls', 'count']) fs.rmSync(f(file), { force: true });
    fs.writeFileSync(path.join(f('names'), STUCK), `${name}\n`);
    const r = await start(await manager(), [`fail:${stuckWords(STUCK)}`, 'ok']);
    assert.deepEqual(r.removed, [], name);
  }
  // Another id in docker's words (an image, a network) is not asked about and not removed, though it is an engine's.
  for (const file of ['calls', 'count']) fs.rmSync(f(file), { force: true });
  fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
  const r = await start(await manager(), [`fail: Error response from daemon: container ${STUCK} is not running`, 'ok']);
  assert.deepEqual(r.removed, []);
  assert.ok(!fs.readFileSync(f('calls'), 'utf8').includes(`{{.Name}} ${STUCK}`));
  // An id is the whole word docker wrote: a longer word that begins like one is not cut down to an id.
  for (const file of ['calls', 'count']) fs.rmSync(f(file), { force: true });
  fs.writeFileSync(path.join(f('names'), STUCK.slice(0, 12)), '/cineharbor-qbittorrent\n');
  const glued = await start(await manager(), [`fail: cannot stop container: ${STUCK.slice(0, 12)}xyz: x`, 'ok']);
  assert.deepEqual(glued.removed, []);
  // A word that is on every object and not an engine is not taken for one.
  for (const file of ['calls', 'count']) fs.rmSync(f(file), { force: true });
  const odd = await start(await manager(), ['fail: dependency constructor failed to start', 'ok']);
  assert.deepEqual(odd.ups, ['--remove-orphans', '--remove-orphans']);
});

test('engines held during a pause of the start end it there: no further try is made', async () => {
  const holds = path.join(tmp, 'stack', 'holds.json');
  for (const [pause, plan, upsBefore] of [
    ['retryPauseMs', [`fail:${NO_VPN}`, 'ok', 'ok'], 1],
    ['quickRetryMs', [`fail:${NO_VPN}`, `fail:${stuckWords(STUCK)}`, 'ok', 'ok'], 2],
  ] as const) {
    for (const file of ['calls', 'count']) fs.rmSync(f(file), { force: true });
    fs.rmSync(holds, { force: true });
    fs.writeFileSync(path.join(f('names'), STUCK), '/cineharbor-qbittorrent\n');
    const sm = await manager();
    sm[pause] = 400;
    fs.writeFileSync(f('plan'), plan.join('\n') + '\n');
    sm.apply();
    const ups = () => (fs.existsSync(f('calls')) ? fs.readFileSync(f('calls'), 'utf8').split('\n').filter((c) => / up -d /.test(c)).length : 0);
    for (let i = 0; i < 400 && ups() < upsBefore; i++) await new Promise((r) => setTimeout(r, 5));
    // "Stop everything" is tapped while the start pauses (the hold is a file; its owner then waits for this run).
    await new Promise((r) => setTimeout(r, 100));
    fs.writeFileSync(holds, JSON.stringify(['stop_everything']));
    while (sm.running) await sm.running.catch(() => {});
    assert.equal(ups(), upsBefore, `${pause}: no "up" after the hold`);
    assert.deepEqual([sm.phase, sm.error, sm.retryAt], ['idle', null, null], 'ended, not failed: nothing is tried again');
    assert.ok(sm.startLines().some((l) => l.endsWith('The start ended there: the engines are held')));
  }
  fs.rmSync(holds, { force: true });
});

test('a tap on "Restart" while the engines are held does not make everything again at the start that follows the release, and a hold takes the mark away', async () => {
  const sm = await manager();
  await sm.hold('stop_everything');
  sm.apply({ recreateAll: true });
  assert.equal(sm.recreateAllNext, false, 'refused: not marked');
  fs.rmSync(path.join(tmp, 'stack', 'holds.json'));
  // Marked by a start that is under way, then held: the mark goes with the hold.
  sm.recreateAllNext = true;
  await sm.hold('library_switch');
  assert.equal(sm.recreateAllNext, false);
  fs.rmSync(path.join(tmp, 'stack', 'holds.json'));
  for (const name of ['calls', 'count']) fs.rmSync(f(name), { force: true });
  const r = await start(sm, [`fail:${NO_VPN}`, 'ok', 'ok']);
  assert.ok(!r.ups.includes('--remove-orphans --force-recreate'), r.ups.join(' | '));
});

test('the try by itself starts nothing once it was taken away: by a hold (also after its release), or when the engines are no longer in error', async () => {
  const starts = (sm: Manager) => sm.startLines().filter((l) => l.endsWith('Starting engines…')).length;
  const words = 'fail: Error response from daemon: something that is not on the list';
  // Held, then released: the release's own start fails too and sets its own try; the old timer must not add a start.
  const sm = await manager();
  sm.retryAfterMs = 300;
  await start(sm, Array(20).fill(words));
  assert.ok((await sm.status()).retryAt);
  await sm.hold('stop_everything');
  assert.equal((await sm.status()).retryAt, null, 'the hold took the waiting try away');
  sm.retryAfterMs = 60_000;
  await sm.release('stop_everything').catch(() => {});
  assert.equal(starts(sm), 2);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(starts(sm), 2, 'the old timer started the engines once more');

  // Stopped meanwhile (a library disk that dropped): the phase is not `error` when the timer comes, so nothing starts.
  const other = await manager();
  other.retryAfterMs = 300;
  for (const name of ['calls', 'count']) fs.rmSync(f(name), { force: true });
  await start(other, Array(20).fill(words));
  await other.stop();
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(starts(other), 1);
  assert.equal(other.phase, 'idle');
});

test('every start error of the engines\' host that is not tried again has its sentence on the screen, in both languages', async () => {
  // The other host's errors (`host_install_timeout`, `host_requires_macos`, stack/hosts.ts) were neither on the list of
  // lasting errors (so a start waiting for the owner to install the app was tried again, three times) nor in the words
  // (so the card showed the code).
  const hosts = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'stack', 'hosts.ts'), 'utf8');
  const manager = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'stack', 'manager.ts'), 'utf8');
  const thrown = [...new Set([...`${hosts}\n${manager}`.matchAll(/'((?:orbstack|host)_(?:requires_macos|install_timeout|moving))'/g)].map((m) => m[1]))].sort();
  // Nothing installs OrbStack any more: its two errors are gone with it.
  assert.deepEqual(thrown, ['host_install_timeout', 'host_moving', 'host_requires_macos']);
  const { startWorthTryingAgain: again } = await import('../src/stack/manager.ts');
  for (const code of thrown) assert.equal(again(new Error(code)), false, code);
  type Words = { setup: { engines: { errors: Record<string, string> } } };
  const en = (await import('../../web/src/i18n/en.ts')).default as unknown as Words;
  const he = (await import('../../web/src/i18n/he.ts')).default as unknown as Words;
  for (const code of thrown) {
    assert.ok(en.setup.engines.errors[code]?.length > 10, `English: ${code}`);
    assert.ok(/[א-ת]/.test(he.setup.engines.errors[code] ?? ''), `Hebrew: ${code}`);
  }
  assert.match(en.setup.engines.errors.host_install_timeout, /Docker Desktop/);
});
