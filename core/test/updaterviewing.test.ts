// An update is not installed by itself while somebody watches (viewing mode), and a restart that is due waits
// for the viewing too; the owner's own tap is never held. Nothing here exits the process, reaches the network or
// waits real minutes: the update site and the package are served from this machine, process.exit is replaced,
// and the clock and the waits are members the tests shorten.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { SettingsStore } from '../src/settings.ts';
import { viewingHold } from '../src/system/viewing.ts';

// The update site, on this machine: a manifest for 99.0.0 and its package. Downloads are counted.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-updv-'));
const stage = path.join(root, 'stage', 'cineharbor-99.0.0-darwin-arm64');
fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
fs.writeFileSync(path.join(stage, 'VERSION'), '99.0.0\n');
const tgz = path.join(root, 'pkg.tar.gz');
execFileSync('tar', ['-czf', tgz, '-C', path.join(root, 'stage'), 'cineharbor-99.0.0-darwin-arm64']);
const sha = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
const keys = crypto.generateKeyPairSync('ed25519');
const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
let downloads = 0;
let manifests = 0;
let base = '';
/** The update site out of reach (a check fails). */
let siteDown = false;
/** The package takes this long to come (a download that is still on its way). */
let packageDelayMs = 0;
/** The package cannot be had (a download that fails). */
let packageBroken = false;
/** The version the update site offers (one older than the running one: nothing newer to install). */
let offered = '99.0.0';
/** What one channel offers instead (`stable`, `beta`), for the tests where the wait meets the two channels. */
let offeredOn: Record<string, string> = {};
/** Each manifest answer takes this long (a check that is still on its way); `delayOn` per channel instead. */
let manifestDelayMs = 0;
let delayOn: Record<string, number> = {};
/** Channels whose manifest request fails (that side of the update site is out of reach). */
let downOn: string[] = [];
/** Manifest requests per channel. */
const asked: Record<string, number> = {};
const server = http.createServer((req, res) => {
  if (req.url?.endsWith('/manifest.json')) {
    manifests++;
    const ch = /\/([^/]+)\/manifest\.json$/.exec(req.url)?.[1] ?? '';
    asked[ch] = (asked[ch] ?? 0) + 1;
    const delay = delayOn[ch] ?? manifestDelayMs;
    if (siteDown || downOn.includes(ch)) {
      res.statusCode = 503;
      return void setTimeout(() => res.end('down'), delay);
    }
    const version = offeredOn[ch] ?? offered;
    const signature = crypto.sign(null, Buffer.from(`cineharbor:${version}:${sha}`), keys.privateKey).toString('base64');
    res.setHeader('content-type', 'application/json');
    return void setTimeout(() => res.end(JSON.stringify({ version, 'darwin-arm64': { url: `${base}/pkg.tar.gz`, sha256: sha, signature } })), delay);
  }
  downloads++;
  if (packageBroken) {
    res.statusCode = 404;
    return res.end('gone');
  }
  if (packageDelayMs) return void setTimeout(() => res.end(fs.readFileSync(tgz)), packageDelayMs);
  res.end(fs.readFileSync(tgz));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
server.unref();
base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.CINEHARBOR_UPDATES_URL = base;
const { Updater } = await import('../src/updater/updater.ts');
const { updateRoutes } = await import('../src/routes/updates.ts');

// The restart is process.exit: counted here, never done.
let exits = 0;
process.exit = (() => {
  exits++;
}) as never;

const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(5);
  }
}

/** The updaters the running test made, with their schedulers' stop functions: ended after it (`afterEach`). */
const made: { w: ReturnType<typeof world>; stops: (() => void)[] }[] = [];

/** An installed CineHarbor (app/current → versions/0.4.2) with its updater, the clock and the waits made short. */
function world(store = new StateStore(openDb(':memory:'))) {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-updv-app-')), 'app');
  fs.mkdirSync(path.join(appDir, 'versions', '0.4.2'), { recursive: true });
  fs.symlinkSync('versions/0.4.2', path.join(appDir, 'current'));
  const u = new Updater(store, appDir, pub);
  const w = { u, store, appDir, watching: true, clock: Date.parse('2026-11-10T20:00:00Z'), logs: [] as string[], installs: [] as string[], exitsBefore: exits };
  u.viewingHold = () => w.watching;
  u.now = () => w.clock;
  u.restartPollMs = 10;
  u.log = (m: string) => w.logs.push(m);
  const own = { w, stops: [] as (() => void)[] };
  made.push(own);
  const start = u.start.bind(u);
  u.start = ((opts: Parameters<typeof start>[0]) => {
    const stop = start(opts);
    own.stops.push(stop);
    return stop;
  }) as typeof u.start;
  return w;
}

// Every test ends its own updaters' waits, passed or failed: a restart left waiting would exit inside a later
// test and fail its count of exits. So: the schedulers stop, nobody watches, no work holds the restart, a round
// or an install still on its way settles, and a restart that is due comes (counted) before the next test.
afterEach(async () => {
  packageDelayMs = 0;
  packageBroken = false;
  siteDown = false;
  offered = '99.0.0';
  offeredOn = {};
  manifestDelayMs = 0;
  delayOn = {};
  downOn = [];
  for (const k of Object.keys(asked)) delete asked[k];
  for (const { w, stops } of made.splice(0)) {
    for (const stop of stops) stop();
    w.watching = false;
    w.u.setBusyCheck(() => null);
    w.store.set('migrate', null);
    await roundOf(w);
    await until(() => !['checking', 'downloading', 'installing'].includes(w.u.status().state), 5000);
    if (w.u.restartWaiting() && exits === w.exitsBefore) await until(() => exits > w.exitsBefore, 15_000);
  }
});
/**
 * The scheduler's install, counted instead of downloading (the round and its waits are the real ones). It ends as
 * an install that put its version in place does: the stored first hold for viewings is cleared.
 */
function countInstalls(w: ReturnType<typeof world>) {
  w.u.install = (async (m: { version: string }) => {
    w.installs.push(m.version);
    w.store.set('update.viewingWait', null);
    return m.version;
  }) as never;
}
/** The scheduler's round in flight, if any (so that a test can let it end before it starts the next one). */
const roundOf = (w: ReturnType<typeof world>) => (w.u as unknown as { round: Promise<void> | null }).round;
const viewingWait = (w: ReturnType<typeof world>) => w.store.get<{ since: number }>('update.viewingWait');
const startFast = (w: ReturnType<typeof world>) => w.u.start({ firstDelayMs: 0, intervalMs: 6 * HOUR, healthyAfterMs: 6 * HOUR, viewingLookMs: 20 });
async function routes(u: InstanceType<typeof Updater>) {
  const app = Fastify();
  await app.register(updateRoutes, { updater: u });
  return app;
}
const tap = (app: Awaited<ReturnType<typeof routes>>) => app.inject({ method: 'POST', url: '/api/update/install' });

test('an automatic update waits while somebody watches, and installs within a look of the end of the viewing', async () => {
  const w = world();
  countInstalls(w);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().lastCheck !== null);
    await sleep(150); // several looks while the viewing holds
    assert.deepEqual(w.installs, [], 'not installed while somebody watches');
    assert.equal(w.u.status().waitingFor, 'viewing');
    assert.equal(w.logs.filter((l) => /waits/.test(l)).length, 1, 'the wait is said once');
    w.watching = false;
    await until(() => w.installs.length > 0, 1000);
    assert.deepEqual(w.installs, ['99.0.0']);
    assert.equal(w.u.status().waitingFor, null);
    assert.equal(w.logs.filter((l) => /goes on/.test(l)).length, 1, 'the end of the wait is said once');
  } finally {
    stop();
  }
});

test('an automatic update waits for viewings twelve hours at most, then installs', async () => {
  const w = world();
  countInstalls(w);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().lastCheck !== null);
    w.clock += 11 * HOUR + 59 * 60_000;
    await sleep(150);
    assert.deepEqual(w.installs, [], 'still waiting just before twelve hours');
    w.clock += 60_000;
    await until(() => w.installs.length > 0, 1000);
    assert.deepEqual(w.installs, ['99.0.0'], 'installed although the viewing goes on');
  } finally {
    stop();
  }
});

test('the twelve hours count from the first time the update held back, across a restart of CineHarbor', async () => {
  const w = world();
  countInstalls(w);
  let stop = startFast(w);
  await until(() => w.u.status().lastCheck !== null);
  await sleep(50);
  stop();
  assert.deepEqual(w.installs, []);
  // CineHarbor restarts 11 hours later (a crash, a reboot), somebody still watching.
  const again = world(w.store);
  again.clock = w.clock + 11 * HOUR;
  countInstalls(again);
  stop = startFast(again);
  try {
    await until(() => again.u.status().lastCheck !== null);
    await sleep(150);
    assert.deepEqual(again.installs, [], 'eleven hours in all: it still waits');
    assert.equal(again.logs.filter((l) => /waits/.test(l)).length, 0, 'the wait was already said before the restart');
    again.clock += HOUR;
    await until(() => again.installs.length > 0, 1000);
    assert.deepEqual(again.installs, ['99.0.0']);
  } finally {
    stop();
  }
});

test('with viewing mode switched off, an automatic update installs at once during a viewing', async () => {
  for (const enabled of [true, false]) {
    const db = openDb(':memory:');
    const w = world(new StateStore(db));
    const settings = new SettingsStore(db);
    settings.update({ viewing: { enabled, up: 512000, down: 2097152 } });
    w.store.set('viewing.state', { on: true, since: w.clock - 20 * 60_000, seenAt: w.clock, playingAt: w.clock, endedAt: null, unknownSince: null, read: null, frozen: {} });
    w.u.viewingHold = () => viewingHold(w.store, settings, w.clock);
    countInstalls(w);
    const stop = startFast(w);
    try {
      await until(() => w.u.status().lastCheck !== null);
      await sleep(100);
      assert.deepEqual(w.installs, enabled ? [] : ['99.0.0'], enabled ? 'mode on: it waits' : 'mode off: installed at once');
    } finally {
      stop();
    }
  }
});

test("the owner's Install now installs and restarts during a viewing", async () => {
  const w = world();
  const app = await routes(w.u);
  const before = downloads;
  const r = await tap(app);
  assert.equal(r.statusCode, 200);
  await until(() => exits > w.exitsBefore, 5000);
  assert.equal(downloads - before, 1);
  assert.equal(w.u.status().state, 'restarting');
});

test("a restart that is due waits for the viewing, and the owner's tap ends the wait without a second download", async () => {
  const w = world();
  const before = downloads;
  // The automatic install: the viewing began while the version downloaded.
  const m = (await w.u.check())!;
  assert.equal(await w.u.install(m), '99.0.0');
  await sleep(800); // well past the half second the restart takes when nothing waits
  assert.equal(exits, w.exitsBefore, 'not restarted while somebody watches');
  assert.equal(w.u.status().state, 'restarting');
  assert.equal(w.u.status().waitingFor, 'viewing');
  // Two devices tap "Restart now" at once.
  const app = await routes(w.u);
  const [a, b] = await Promise.all([tap(app), tap(app)]);
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  await until(() => exits > w.exitsBefore, 2000);
  await sleep(600);
  assert.equal(exits - w.exitsBefore, 1, 'one restart');
  assert.equal(downloads - before, 1, 'no second download');
});

test('a restart that waits for a viewing goes ahead after six hours at most', async () => {
  const w = world();
  const m = (await w.u.check())!;
  await w.u.install(m);
  await sleep(800);
  assert.equal(exits, w.exitsBefore, 'waits while somebody watches');
  w.clock += 6 * HOUR;
  await until(() => exits > w.exitsBefore, 2000);
});

test('a check during a waiting restart leaves the state as it is', async () => {
  const w = world();
  w.watching = false;
  // Organize begins while the version downloads (after the install's own look): the restart waits for it.
  let organizing = true;
  let asked = 0;
  w.u.setBusyCheck(() => (organizing && ++asked > 1 ? 'organize_running' : null));
  const m = (await w.u.check())!;
  await w.u.install(m);
  assert.equal(w.u.status().state, 'restarting');
  await w.u.check();
  assert.equal(w.u.status().state, 'restarting', 'a check does not say "idle" while the restart waits');
  organizing = false;
  await until(() => exits > w.exitsBefore, 2000);
});

test('a tap that would end a waiting restart is refused while Organize runs, as before', async () => {
  const w = world();
  const m = (await w.u.check())!;
  await w.u.install(m); // waits for the viewing
  w.u.setBusyCheck(() => 'organize_running');
  const app = await routes(w.u);
  assert.equal((await tap(app)).statusCode, 200);
  await sleep(800);
  assert.equal(exits, w.exitsBefore, 'not restarted in the middle of Organize');
  assert.equal(w.u.status().error, 'organize_running');
  assert.equal(w.u.status().state, 'restarting');
  w.u.setBusyCheck(() => null);
  w.watching = false;
  await until(() => exits > w.exitsBefore, 2000);
});

test('the update status says what the automatic install or the restart waits for', async () => {
  const w = world();
  assert.equal(w.u.status().waitingFor, null, 'nothing waits');
  const m = (await w.u.check())!;
  await w.u.install(m);
  assert.equal(w.u.status().waitingFor, 'viewing');
  w.u.setBusyCheck(() => 'organize_running');
  assert.equal(w.u.status().waitingFor, 'organize_running');
  w.store.set('migrate', { phase: 'switching' });
  assert.equal(w.u.status().waitingFor, 'library_switch_running');
  w.store.set('migrate', { phase: 'done' });
  w.u.setBusyCheck(() => null);
  w.watching = false;
  await until(() => exits > w.exitsBefore, 2000);
});

test('a check that fails while the update waits for a viewing keeps the wait and its twelve hours', async () => {
  const w = world();
  countInstalls(w);
  // The six-hourly round made short, so that several come during the wait.
  const stop = w.u.start({ firstDelayMs: 0, intervalMs: 30, healthyAfterMs: 6 * HOUR, viewingLookMs: 20 });
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    w.clock += 6 * HOUR;
    siteDown = true; // the rounds of the next hours cannot reach the update site
    await sleep(150);
    assert.equal(w.u.status().waitingFor, 'viewing', 'still waiting for the viewing');
    siteDown = false;
    await sleep(100);
    w.clock += 6 * HOUR;
    await until(() => w.installs.length > 0, 1000);
    assert.deepEqual(w.installs, ['99.0.0'], 'installed twelve hours after the first hold, the failed checks notwithstanding');
  } finally {
    siteDown = false;
    stop();
  }
});

test('switching automatic updates off ends the wait for a viewing', async () => {
  const w = world();
  countInstalls(w);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    w.u.autoUpdate = false;
    assert.equal(w.u.status().waitingFor, null, 'the page no longer says it installs by itself');
    w.watching = false;
    await sleep(150);
    assert.deepEqual(w.installs, []);
  } finally {
    stop();
  }
});

test("Install now during the automatic wait for a viewing ends that wait and installs at once", async () => {
  const w = world();
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const before = downloads;
    assert.equal((await tap(await routes(w.u))).statusCode, 200);
    await until(() => exits > w.exitsBefore, 5000);
    assert.equal(downloads - before, 1);
    assert.equal(w.u.status().waitingFor, null);
    assert.equal(w.logs.filter((l) => /goes on/.test(l)).length, 1);
  } finally {
    stop();
  }
});

test('after twelve hours of waiting for viewings, the update installs and CineHarbor restarts though the viewing goes on', async () => {
  const w = world();
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    w.clock += 12 * HOUR;
    await until(() => w.u.status().state === 'restarting', 3000);
    await sleep(800); // well past the half second the restart takes when nothing waits
    assert.equal(w.u.status().waitingFor, null, 'the restart does not wait again for the viewing');
    assert.ok(exits > w.exitsBefore, 'restarted after the twelve hours, somebody still watching');
  } finally {
    stop();
    w.watching = false;
  }
});

test('a restart after a wait for viewings waits for a new viewing only up to twelve hours from the first hold, which State now sees', async () => {
  const w = world();
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const first = w.clock;
    // Eleven hours later the viewing ends, and a new one begins while the version downloads.
    w.clock += 11 * HOUR;
    packageDelayMs = 300;
    w.watching = false;
    await until(() => w.u.status().state === 'downloading', 3000);
    w.watching = true;
    await until(() => w.u.status().state === 'restarting', 3000);
    assert.equal(w.u.status().waitingFor, 'viewing', 'the restart waits for the new viewing');
    assert.equal(w.u.waitingSince(), first, 'State now sees the whole wait, from the first hold');
    await sleep(100);
    assert.equal(exits, w.exitsBefore, 'not restarted inside the twelve hours');
    w.clock += HOUR;
    await until(() => exits > w.exitsBefore, 2000);
  } finally {
    packageDelayMs = 0;
    stop();
    w.watching = false;
  }
});

test("an Install tap during the round's check leaves no wait for a viewing behind", async () => {
  const w = world();
  // The round's check is slow (the update site answers late); the owner taps meanwhile.
  const check = w.u.check.bind(w.u);
  let first = true;
  w.u.check = (async () => {
    if (first) {
      first = false;
      await sleep(300);
    }
    return check();
  }) as never;
  packageDelayMs = 800; // the owner's install is still on its way when the round's check comes back
  const stop = startFast(w);
  try {
    await sleep(50);
    assert.equal((await tap(await routes(w.u))).statusCode, 200);
    await sleep(400);
    assert.equal(w.u.status().state, 'downloading', "the owner's install is on its way");
    assert.equal(w.store.get('update.viewingWait'), null, 'no wait record while the owner installs');
    assert.equal(w.logs.filter((l) => /waits — somebody/.test(l)).length, 0, 'no log line that it waits');
    await until(() => exits > w.exitsBefore, 3000);
  } finally {
    packageDelayMs = 0;
    stop();
    w.watching = false;
  }
});

test('a restart that waits for a viewing keeps the new version on trial through the health check of the version still running', async () => {
  const w = world();
  w.u.version = '0.4.2';
  try {
    const m = (await w.u.check())!;
    await w.u.install(m); // put in place within the first 90 s; the restart waits for the viewing
    assert.equal(w.u.status().waitingFor, 'viewing');
    w.u.confirmHealthy(); // the 90 s timer of the version still running
    const pending = path.join(w.appDir, 'pending');
    assert.equal(fs.existsSync(pending) && fs.readFileSync(pending, 'utf8'), '99.0.0\n0.4.2\n0\n', 'the new version is still on trial');
    assert.deepEqual(fs.readdirSync(path.join(w.appDir, 'versions')).sort(), ['0.4.2', '99.0.0'], 'and its way back is kept');
  } finally {
    w.watching = false; // the waiting restart ends
  }
  await until(() => exits > w.exitsBefore, 2000);
});

test('the health check removes no version folder while an install is on its way', async () => {
  const w = world();
  w.watching = false;
  w.u.version = '0.4.2';
  for (const v of ['0.4.0', '0.4.1']) fs.mkdirSync(path.join(w.appDir, 'versions', v));
  packageDelayMs = 300;
  try {
    const m = (await w.u.check())!;
    const install = w.u.install(m);
    await until(() => w.u.status().state === 'downloading');
    // The new folder is moved in before `current` is switched: until the install is over, nothing is removed.
    w.u.confirmHealthy();
    assert.deepEqual(fs.readdirSync(path.join(w.appDir, 'versions')).sort(), ['0.4.0', '0.4.1', '0.4.2']);
    await install;
  } finally {
    packageDelayMs = 0;
  }
  await until(() => exits > w.exitsBefore, 2000);
});

test('Restart now works on a waiting restart while the update site is out of reach', async () => {
  const w = world();
  try {
    const m = (await w.u.check())!;
    await w.u.install(m); // the restart waits for the viewing
    siteDown = true;
    const r = await tap(await routes(w.u));
    assert.equal(r.statusCode, 200, 'no check is needed: the new version is already in place');
    await until(() => exits > w.exitsBefore, 2000);
  } finally {
    siteDown = false;
    w.watching = false;
  }
});

test('Restart now restarts at once, not at the next look of the waiting restart', async () => {
  const w = world();
  w.u.restartPollMs = 5_000; // the restart looks again only every 5 s here
  try {
    const m = (await w.u.check())!;
    await w.u.install(m);
    await sleep(50);
    assert.equal(exits, w.exitsBefore);
    assert.equal((await tap(await routes(w.u))).statusCode, 200);
    await until(() => exits > w.exitsBefore, 1500);
  } finally {
    w.watching = false;
  }
});

test('the update rounds never overlap: one check at a time however often the timer ticks', async () => {
  const w = world();
  countInstalls(w);
  const check = w.u.check.bind(w.u);
  let inFlight = 0;
  let most = 0;
  w.u.check = (async () => {
    most = Math.max(most, ++inFlight);
    try {
      await sleep(100); // the update site answers slowly
      return await check();
    } finally {
      inFlight--;
    }
  }) as never;
  const stop = w.u.start({ firstDelayMs: 0, intervalMs: 20, healthyAfterMs: 6 * HOUR, viewingLookMs: 20 });
  try {
    await sleep(350);
    assert.ok(w.u.status().lastCheck !== null, 'rounds ran');
    assert.equal(most, 1, 'never two rounds at once');
  } finally {
    stop();
    await until(() => inFlight === 0, 2000); // no round of this test reaches into the next
  }
});

test('while a restart waits, the update round asks the update site nothing', async () => {
  const w = world();
  const m = (await w.u.check())!;
  await w.u.install(m); // the restart waits for the viewing
  const before = manifests;
  const stop = w.u.start({ firstDelayMs: 0, intervalMs: 20, healthyAfterMs: 6 * HOUR, viewingLookMs: 20 });
  try {
    await sleep(150);
    assert.equal(manifests - before, 0, 'no check, no second download');
  } finally {
    stop();
    w.watching = false;
  }
  await until(() => exits > w.exitsBefore, 2000);
});


test('an install that fails after the twelve hours keeps the first hold for State now', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const first = w.u.waitingSince();
    w.clock += 12 * HOUR;
    packageBroken = true; // the twelve-hour install's download fails
    await until(() => w.u.status().state === 'error', 3000);
    packageBroken = false;
    stop();
    await roundOf(w);
    assert.equal(viewingWait(w)?.since, first, 'the first hold is kept: the new version is not in place');
    assert.ok(w.u.status().waitingFor !== 'viewing' || w.u.waitingSince() === first, 'State now sees the whole wait');
    // The next round, six hours later; somebody still watches.
    w.clock += 6 * HOUR;
    const before = downloads;
    stop = startFast(w);
    await until(() => w.u.status().state === 'restarting', 3000);
    assert.equal(downloads - before, 1, 'installed at once: the twelve hours are long over');
    assert.equal(w.logs.filter((l) => /waits — somebody/.test(l)).length, 1, 'no second wait');
    assert.equal(w.logs.filter((l) => /no longer waits/.test(l)).length, 1, 'the end of the wait was said once, at the twelve hours');
    await until(() => exits > w.exitsBefore, 2000); // and CineHarbor restarts though the viewing goes on
    assert.equal(viewingWait(w), null, 'cleared once the new version is in place');
  } finally {
    packageBroken = false;
    stop();
    w.watching = false;
  }
});

test('an install that went on because the viewing ended and then failed leaves no hold: a new viewing begins a wait of its own', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    // Three hours later the viewing ends; the install's download fails.
    w.clock += 3 * HOUR;
    packageBroken = true;
    w.watching = false;
    await until(() => w.u.status().state === 'error', 3000);
    packageBroken = false;
    stop();
    await roundOf(w);
    assert.equal(viewingWait(w), null, 'the wait for viewings ended with the viewing');
    assert.equal(w.u.status().waitingFor, null, 'nothing waits for a viewing while nobody watches');
    // A new viewing; the next round, three hours later, holds again: a new wait, from its own beginning.
    w.watching = true;
    w.clock += 3 * HOUR;
    const newHold = w.clock;
    stop = startFast(w);
    await until(() => w.u.status().waitingFor === 'viewing');
    assert.equal(w.u.waitingSince(), newHold, 'State now sees the new wait from its beginning');
    assert.equal(w.logs.filter((l) => /waits — somebody/.test(l)).length, 2, 'the new wait is said');
    // Twelve hours from the first hold, but only six from the new one: it still waits.
    const before = downloads;
    w.clock += 6 * HOUR;
    await sleep(150);
    assert.equal(downloads - before, 0, 'not installed during the new viewing');
    assert.equal(exits, w.exitsBefore);
  } finally {
    packageBroken = false;
    stop();
    w.watching = false;
  }
});

test('an install that failed after a short wait long ago does not cut a new viewing short', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    // One hour later the viewing ends; the install's download fails (a broken package, the Mac's connection).
    w.clock += 1 * HOUR;
    packageBroken = true;
    w.watching = false;
    await until(() => w.u.status().state === 'error', 3000);
    stop();
    await roundOf(w);
    // A day later (rounds in between also failed: the package stayed broken) a fixed package is there, and the
    // next round meets a new viewing. The update has waited one hour for viewings in all.
    packageBroken = false;
    w.clock += 24 * HOUR;
    w.watching = true;
    const before = downloads;
    stop = startFast(w);
    await until(() => w.u.status().waitingFor === 'viewing');
    await sleep(150);
    assert.equal(downloads - before, 0, 'the new viewing is waited for: it has waited one hour for viewings, not twelve');
    assert.equal(exits, w.exitsBefore, 'no restart in the middle of the new viewing');
    assert.equal(w.u.waitingSince(), w.clock, 'a new wait, from its own beginning');
    assert.equal(w.logs.filter((l) => /waits — somebody/.test(l)).length, 2, 'the new wait is said');
  } finally {
    packageBroken = false;
    stop();
    w.watching = false;
  }
});

test("an owner's Install tap whose install fails leaves no wait behind, and a later viewing is waited for", async () => {
  const w = world();
  const app = await routes(w.u);
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    stop();
    await roundOf(w);
    // The owner taps Install now during the viewing; the download fails.
    w.clock += HOUR;
    packageBroken = true;
    assert.equal((await tap(app)).statusCode, 200);
    await until(() => w.u.status().state === 'error', 3000);
    packageBroken = false;
    assert.equal(viewingWait(w), null, "the owner's tap ended the wait for viewings");
    // The next day, a new viewing: the automatic install waits for it, from its own beginning.
    w.clock += 24 * HOUR;
    const before = downloads;
    stop = startFast(w);
    await until(() => w.u.status().waitingFor === 'viewing');
    await sleep(150);
    assert.equal(downloads - before, 0, 'not installed during the new viewing');
    assert.equal(w.u.waitingSince(), w.clock);
  } finally {
    packageBroken = false;
    stop();
    w.watching = false;
    await app.close();
  }
});

test('a wait for a viewing is cleared when there is nothing newer to install any more', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    w.clock += 12 * HOUR;
    packageBroken = true; // the install after the twelve hours fails: the first hold is kept
    await until(() => w.u.status().state === 'error', 3000);
    packageBroken = false;
    stop();
    await roundOf(w);
    assert.ok(viewingWait(w));
    offered = '0.0.1'; // the version is withdrawn
    const before = downloads;
    stop = startFast(w);
    await until(() => w.u.status().state === 'idle');
    await roundOf(w);
    assert.equal(viewingWait(w), null, 'nothing waits any more');
    assert.equal(downloads - before, 0);
    assert.equal(w.logs.filter((l) => /no longer waits/.test(l)).length, 1, 'the end of the wait was said once, when it went on');
  } finally {
    packageBroken = false;
    offered = '99.0.0';
    stop();
  }
});

test('a viewing that ends before the twelve hours installs, and its wait ends as the install begins', async () => {
  const w = world();
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    packageDelayMs = 300;
    w.watching = false;
    await until(() => w.u.status().state === 'downloading', 3000);
    assert.equal(viewingWait(w), null, 'the wait for viewings is over: the viewing is');
    assert.equal(w.u.status().waitingFor, null, 'the screens say no wait while it installs');
    await until(() => w.u.status().state === 'restarting', 3000);
    assert.equal(w.logs.filter((l) => /goes on/.test(l)).length, 1, 'the end of the wait is said once');
    await until(() => exits > w.exitsBefore, 2000);
  } finally {
    packageDelayMs = 0;
    stop();
  }
});

test('a check that fails after the viewing ended ends the wait, and the log says the update site did not answer', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    siteDown = true; // the round after the viewing cannot reach the update site
    w.watching = false;
    await until(() => w.u.status().state === 'error', 3000);
    await roundOf(w);
    assert.equal(w.u.status().waitingFor, null, 'nobody watches: the page does not say it waits for the viewing');
    assert.equal(viewingWait(w), null, 'nothing is waited for any more');
    const said = w.logs.filter((l) => /no longer waits/.test(l));
    assert.equal(said.length, 1);
    assert.match(said[0], /the viewing is over; the update site did not answer; the next round tries again/);
    assert.doesNotMatch(said[0], /goes on/, 'nothing goes on: nothing was installed');
    siteDown = false;
    // A new viewing; the next round, six hours later, holds again: a new wait from its own beginning.
    w.watching = true;
    stop();
    await roundOf(w);
    w.clock += 6 * HOUR;
    stop = startFast(w);
    await until(() => w.u.status().waitingFor === 'viewing');
    assert.equal(w.u.waitingSince(), w.clock);
  } finally {
    siteDown = false;
    stop();
    w.watching = false;
  }
});

test('a check that fails once the twelve hours are over keeps the first hold, and the next round installs at once', async () => {
  const w = world();
  let stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const first = w.u.waitingSince();
    siteDown = true; // the round at the twelve hours cannot reach the update site
    w.clock += 12 * HOUR;
    await until(() => w.u.status().state === 'error', 3000);
    stop();
    await roundOf(w);
    assert.equal(viewingWait(w)?.since, first, 'the first hold is kept: nothing was installed');
    assert.equal(w.u.status().waitingFor, null, 'the page does not say it waits for the end of the viewing: it does not');
    siteDown = false;
    // The next round, somebody still watching: the twelve hours are long over.
    w.clock += 6 * HOUR;
    const before = downloads;
    stop = startFast(w);
    await until(() => exits > w.exitsBefore, 3000);
    assert.equal(downloads - before, 1, 'installed at once, and restarted though the viewing goes on');
    assert.equal(w.logs.filter((l) => /waits — somebody/.test(l)).length, 1, 'no second wait');
  } finally {
    siteDown = false;
    stop();
    w.watching = false;
  }
});

test('a round that went on after the twelve hours ends the minute look: a failed install is not tried again at once', async () => {
  const w = world();
  // The minute look of this scheduler is pending while another round (the six-hourly one, here a second
  // scheduler's first round) goes on after the twelve hours and fails.
  const looking = w.u.start({ firstDelayMs: 0, intervalMs: 6 * HOUR, healthyAfterMs: 6 * HOUR, viewingLookMs: 400 });
  let stop = () => {};
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    w.clock += 12 * HOUR;
    packageBroken = true;
    const before = downloads;
    stop = startFast(w);
    await until(() => w.u.status().state === 'error', 3000);
    await roundOf(w);
    assert.equal(downloads - before, 1);
    await sleep(600); // the pending look comes
    await roundOf(w);
    assert.equal(downloads - before, 1, 'the look found nothing waiting: no second try');
  } finally {
    packageBroken = false;
    looking();
    stop();
    w.watching = false;
  }
});

/**
 * An owner's Install tap during the automatic wait for a viewing, refused because `refuse` holds work a restart
 * would cut off. The wait must stay as it was: the page still says it installs when the viewing is over, and the
 * minute look installs once the work and the viewing are over.
 */
async function refusedTapKeepsTheWait(refuse: (w: ReturnType<typeof world>) => void, done: (w: ReturnType<typeof world>) => void, reason: string) {
  const w = world();
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const first = w.u.waitingSince();
    refuse(w);
    const before = downloads;
    assert.equal((await tap(app)).statusCode, 200);
    await sleep(50);
    assert.equal(w.u.status().error, reason, 'the refusal is shown');
    assert.equal(viewingWait(w)?.since, first, 'the refused tap did not end the wait');
    assert.equal(w.u.status().waitingFor, 'viewing', 'the page still says it installs when the viewing is over');
    assert.equal(w.logs.filter((l) => /goes on/.test(l)).length, 0, 'the log does not say it goes on: nothing went on');
    done(w); // the work is over; somebody still watches
    await sleep(100);
    assert.equal(downloads - before, 0, 'not installed while somebody watches');
    assert.equal(w.u.status().waitingFor, 'viewing');
    w.watching = false; // the viewing ends
    await until(() => downloads - before > 0, 1000);
    await until(() => exits > w.exitsBefore, 3000);
    assert.equal(downloads - before, 1, 'installed within a look of the end of the viewing');
  } finally {
    stop();
    w.watching = false;
    await app.close();
  }
}

test('an owner tap refused for Organize during a viewing wait keeps the wait (the look installs after the viewing)', async () => {
  await refusedTapKeepsTheWait(
    (w) => w.u.setBusyCheck(() => 'organize_running'),
    (w) => w.u.setBusyCheck(() => null),
    'organize_running',
  );
});

test('an owner tap refused for a library switch during a viewing wait keeps the wait (the look installs after the viewing)', async () => {
  await refusedTapKeepsTheWait(
    (w) => w.store.set('migrate', { phase: 'switching' }),
    (w) => w.store.set('migrate', { phase: 'done' }),
    'library_switch_running',
  );
});

test('an owner tap that is not refused ends the wait for a viewing at once, while its download is still on its way', async () => {
  const w = world();
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    packageDelayMs = 500;
    assert.equal((await tap(app)).statusCode, 200);
    assert.equal(w.u.status().state, 'downloading', "the owner's install is on its way");
    assert.equal(viewingWait(w), null, 'the wait for viewings ended with the tap');
    assert.equal(w.u.status().waitingFor, null);
    assert.deepEqual(w.logs.filter((l) => /goes on/.test(l)), ['Update: no longer waits for the viewing, goes on (Install now was tapped)']);
    await until(() => exits > w.exitsBefore, 3000);
  } finally {
    packageDelayMs = 0;
    stop();
    w.watching = false;
    await app.close();
  }
});

test('an owner tap that joins an install already on its way is not refused, and its restart does not wait for the viewing', async () => {
  const w = world();
  w.watching = false;
  const app = await routes(w.u);
  try {
    // The automatic install begins while nobody watches; the package is slow to come.
    const m = (await w.u.check())!;
    packageDelayMs = 400;
    const auto = w.u.install(m).catch(() => {});
    await until(() => w.u.status().state === 'downloading');
    // Meanwhile a viewing begins and Organize starts moving files; the owner taps Install now.
    w.watching = true;
    w.u.setBusyCheck(() => 'organize_running');
    assert.equal((await tap(app)).statusCode, 200);
    await auto;
    assert.equal(w.u.status().state, 'restarting');
    assert.equal(w.u.status().waitingFor, 'organize_running', 'the restart waits for Organize');
    w.u.setBusyCheck(() => null); // Organize ends; somebody still watches
    await until(() => exits > w.exitsBefore, 2000);
    assert.equal(w.u.status().waitingFor, null, "the owner's tap: the restart does not wait for the viewing");
  } finally {
    packageDelayMs = 0;
    w.watching = false;
    await app.close();
  }
});

// Where the wait for a viewing meets the two update channels (test versions, and versions sent to everybody).
// The running version is 0.1.0-dev: 0.0.9 is older, 99.0.0 newer.

const saveChannel = (app: Awaited<ReturnType<typeof routes>>, channel: string) =>
  app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel } });

test("a Mac on test versions that waits for a viewing, once the box is unticked, ends the wait at the next look and never installs the test version", async () => {
  offeredOn = { beta: '99.0.0', stable: '0.0.9' };
  const w = world();
  w.u.setChannel('beta');
  countInstalls(w);
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    // The owner unticks "get new versions before everyone else"; somebody still watches.
    const r = await saveChannel(app, 'stable');
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().available, false, 'nothing newer for everybody');
    await sleep(150); // several looks
    assert.equal(w.u.status().waitingFor, null, 'no wait for a version that is no longer on offer');
    assert.equal(viewingWait(w), null);
    w.watching = false;
    await sleep(150);
    assert.deepEqual(w.installs, [], 'the test version is not installed');
  } finally {
    stop();
    await app.close();
  }
});

test("on versions for everybody, while somebody watches, ticking the box makes the test version wait for the viewing of its own and install when it is over", async () => {
  offeredOn = { beta: '99.0.0', stable: '0.0.9' };
  const w = world();
  countInstalls(w);
  const app = await routes(w.u);
  // The first round finds nothing newer for everybody; its scheduler is stopped, so that no round can come
  // while the box is saved, and the round after the save is the next scheduler's first.
  const first = startFast(w);
  let stop = () => {};
  try {
    await until(() => w.u.status().lastCheck !== null && !roundOf(w));
    first();
    assert.equal(w.u.status().waitingFor, null, 'nothing newer for everybody: nothing waits');
    const r = await saveChannel(app, 'beta');
    assert.equal(r.json().available, true, 'the test version is on offer at once');
    assert.equal(viewingWait(w), null, 'the save itself begins no wait');
    assert.equal(r.json().waitingFor, null);
    // A minute later, the next round.
    w.clock += 60_000;
    const round = w.clock;
    stop = startFast(w);
    await until(() => w.u.status().waitingFor === 'viewing', 1000);
    assert.equal(viewingWait(w)!.since, round, 'a wait of its own, from the round after the box was ticked, not from the save');
    assert.deepEqual(w.installs, [], 'not installed while somebody watches');
    w.watching = false;
    await until(() => w.installs.length > 0, 1000);
    assert.deepEqual(w.installs, ['99.0.0']);
  } finally {
    first();
    stop();
    await app.close();
  }
});

test('changing the channel while the restart is due neither undoes the restart nor downloads the version again', async () => {
  const w = world();
  const before = downloads;
  const m = (await w.u.check())!;
  await w.u.install(m); // in place; the restart waits for the viewing
  assert.equal(w.u.status().waitingFor, 'viewing');
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    const r = await saveChannel(app, 'beta');
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().state, 'restarting', 'still restarting into the new version');
    await sleep(100); // the round and its looks meanwhile
    assert.equal(w.u.restartWaiting()?.version, '99.0.0', 'the restart is still due');
    assert.equal(fs.readlinkSync(path.join(w.appDir, 'current')), path.join('versions', '99.0.0'));
    // "Restart now" after the change: the page is told the version that comes back up.
    const t = await tap(app);
    assert.deepEqual(t.json(), { ok: true, version: '99.0.0' });
    await until(() => exits > w.exitsBefore, 2000);
    assert.equal(downloads - before, 1, 'one download in all');
    assert.equal(w.store.get('update.channel'), 'beta', 'the choice is kept for the new version');
  } finally {
    stop();
    await app.close();
  }
});

test('saving only the channel while an update waits for a viewing keeps automatic installs on, and the save itself does not end the wait', async () => {
  offeredOn = { stable: '99.0.0', beta: '99.0.0' };
  const w = world();
  countInstalls(w);
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    const since = viewingWait(w)!.since;
    const r = await saveChannel(app, 'beta');
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().autoUpdate, true, 'automatic installs stay on');
    assert.equal(w.u.autoUpdate, true);
    assert.equal(r.json().waitingFor, 'viewing', 'the save does not end the wait');
    assert.equal(viewingWait(w)?.since, since, 'nor start its twelve hours again');
    // What the next look finds: the viewing is over, the version on the new channel installs.
    w.watching = false;
    await until(() => w.installs.length > 0, 1000);
    assert.deepEqual(w.installs, ['99.0.0']);
  } finally {
    stop();
    await app.close();
  }
});

test('Install while the install the wait for a viewing had held is on its way answers with that version, and the tap is the owner\'s', async () => {
  const w = world();
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    // The viewing ends; the look starts the install, and the package is slow to come.
    packageDelayMs = 400;
    const before = downloads;
    w.watching = false;
    await until(() => w.u.status().state === 'downloading', 2000);
    // A newer version comes out meanwhile, and somebody starts watching again; the owner taps Install now.
    offered = '99.1.0';
    w.watching = true;
    const r = await tap(app);
    assert.deepEqual(r.json(), { ok: true, version: '99.0.0' }, 'the page waits for the version being installed');
    await until(() => exits > w.exitsBefore, 3000);
    assert.equal(downloads - before, 1, 'one download: the tap joined the install on its way');
    assert.equal(w.u.status().waitingFor, null, "the owner's tap: the restart does not wait for the viewing");
  } finally {
    packageDelayMs = 0;
    stop();
    w.watching = false;
    await app.close();
  }
});

test('the box changed while the round\'s own check is on its way: the dropped answer told nothing, the wait goes on, and the new side\'s version installs once the viewing is over', async () => {
  // Core restarted an hour into a viewing (the wait is stored); 30 s later its first round asks the stable side,
  // and while that answer is on its way the owner ticks "get new versions before everyone else".
  offeredOn = { stable: '99.0.0', beta: '99.1.0' };
  delayOn = { stable: 300 };
  const w = world();
  w.store.set('update.viewingWait', { since: w.clock - HOUR });
  countInstalls(w);
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => (asked.stable ?? 0) > 0 && !!roundOf(w));
    const r = await saveChannel(app, 'beta');
    assert.equal(r.statusCode, 200);
    await until(() => !roundOf(w), 2000); // the stable answer came, and was dropped
    assert.equal(w.u.status().waitingFor, 'viewing', 'the wait goes on: the dropped answer said nothing');
    assert.equal(viewingWait(w)?.since, w.clock - HOUR, 'with its twelve hours counted from the first hold');
    assert.deepEqual(w.logs.filter((l) => /nothing to install/.test(l)), [], 'never "nothing to install"');
    w.watching = false;
    await until(() => w.installs.length > 0, 2000);
    assert.deepEqual(w.installs, ['99.1.0'], 'the test version, once the viewing is over');
  } finally {
    stop();
    await app.close();
  }
});

const checkRoute = (app: Awaited<ReturnType<typeof routes>>) => app.inject({ method: 'POST', url: '/api/update/check' });
/** The scheduler with a slow minute look, so that what a test sets up lands before the look comes. */
const startSlowLook = (w: ReturnType<typeof world>) => w.u.start({ firstDelayMs: 0, intervalMs: 6 * HOUR, healthyAfterMs: 6 * HOUR, viewingLookMs: 600 });

test('a failed answer of the side just left does not keep a wait going that the new side\'s check has ended', async () => {
  // On test versions, waiting for a viewing. "Check for updates" asks the test side, which is out of reach and
  // slow to say so; meanwhile the owner unticks the box, and the stable side answers at once: nothing newer.
  offeredOn = { beta: '99.0.0', stable: '0.0.9' };
  const w = world();
  w.u.setChannel('beta');
  countInstalls(w);
  const app = await routes(w.u);
  const stop = startSlowLook(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing' && !roundOf(w));
    downOn = ['beta'];
    delayOn = { beta: 150 };
    const late = checkRoute(app);
    await until(() => asked.beta === 2);
    assert.equal((await saveChannel(app, 'stable')).json().available, false);
    await late; // the test side's failure comes after the switch, and is dropped
    // The look (600 ms after the wait began) finds that the stable side offers nothing newer: the round ends the wait.
    await until(() => viewingWait(w) === null, 2000);
    assert.equal(w.u.status().waitingFor, null);
    assert.deepEqual(w.installs, []);
  } finally {
    stop();
    await app.close();
  }
});

test('a good answer of the side just left does not make the looks ask the update site during the viewing', async () => {
  // On versions for everybody, waiting for a viewing. "Check for updates" asks the stable side, slow to answer;
  // meanwhile the owner ticks the box, and the test side cannot be reached: that check told nothing.
  offeredOn = { stable: '99.0.0', beta: '99.1.0' };
  const w = world();
  countInstalls(w);
  const app = await routes(w.u);
  const stop = startSlowLook(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing' && !roundOf(w));
    downOn = ['beta'];
    delayOn = { stable: 150 };
    const late = checkRoute(app);
    await until(() => asked.stable === 2);
    await saveChannel(app, 'beta');
    await late; // the stable side's version comes after the switch, and is dropped
    const askedBeta = asked.beta;
    await sleep(900); // the look comes, and comes again
    assert.equal(asked.beta, askedBeta, 'the looks read the stored hold, and ask nothing while somebody watches');
    assert.equal(w.u.status().waitingFor, 'viewing');
    assert.deepEqual(w.installs, []);
  } finally {
    stop();
    await app.close();
  }
});

test('Install while an install is on its way and the update site cannot be reached joins it as the owner\'s', async () => {
  const w = world();
  const app = await routes(w.u);
  const stop = startFast(w);
  try {
    await until(() => w.u.status().waitingFor === 'viewing');
    // The viewing ends; the look starts the install, and the package is slow to come.
    packageDelayMs = 400;
    w.watching = false;
    await until(() => w.u.status().state === 'downloading', 2000);
    // The update site goes out of reach, somebody starts watching again, and the owner taps Install now.
    siteDown = true;
    w.watching = true;
    const r = await tap(app);
    assert.equal(r.statusCode, 200, 'no check is needed to join an install on its way');
    assert.deepEqual(r.json(), { ok: true, version: '99.0.0' });
    await until(() => exits > w.exitsBefore, 3000);
    assert.equal(w.u.status().waitingFor, null, "the owner's tap: the restart does not wait for the viewing");
  } finally {
    packageDelayMs = 0;
    stop();
    w.watching = false;
    await app.close();
  }
});

test('Install answers with the version being installed when that install began during its own check', async () => {
  const w = world();
  w.watching = false;
  const m = (await w.u.check())!;
  const app = await routes(w.u);
  try {
    // A newer version comes out; Install's check is slow, and meanwhile the timer starts installing 99.0.0.
    offered = '99.1.0';
    manifestDelayMs = 200;
    packageDelayMs = 600;
    const before = manifests;
    const t = tap(app);
    await until(() => manifests > before);
    void w.u.install(m).catch(() => {});
    const r = await t;
    assert.deepEqual(r.json(), { ok: true, version: '99.0.0' }, 'the page waits for the version that comes back up');
    await until(() => exits > w.exitsBefore, 3000);
  } finally {
    await app.close();
  }
});

test('Install answers with the version whose restart is due when that install ended during its own check', async () => {
  const w = world();
  const m = (await w.u.check())!;
  const app = await routes(w.u);
  try {
    offered = '99.1.0';
    manifestDelayMs = 300;
    const before = manifests;
    const t = tap(app);
    await until(() => manifests > before);
    // The timer's install puts 99.0.0 in place during Install's check; its restart waits for the viewing.
    await w.u.install(m);
    assert.equal(w.u.restartWaiting()?.version, '99.0.0');
    const r = await t;
    assert.deepEqual(r.json(), { ok: true, version: '99.0.0' }, 'the version in place, not the newer one the check found');
    await until(() => exits > w.exitsBefore, 3000);
    assert.equal(w.u.restartWaiting()?.version, '99.0.0', 'no second install');
  } finally {
    await app.close();
  }
});
