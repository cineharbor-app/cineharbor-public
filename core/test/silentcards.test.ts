import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

// The engines card, the VPN's line and Home's health while the engines' host or the VPN's container is silent.

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-silentcards-'));
process.env.DOCKER_HOST = 'unix:///nonexistent.sock';
const { SilentEngines } = await import('../src/engines/quick.ts');
const { stackRoutes } = await import('../src/routes/stack.ts');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timeout = (ms: number) => new Promise<never>((_, rej) => setTimeout(() => rej(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), ms));
const memState = () => ({ get: () => null, set: () => {} });

/** The stack's routes over a made-up manager. */
async function card(stack: Record<string, unknown>, limit = 100) {
  const app = Fastify();
  await app.register(stackRoutes, {
    stack: { holds: () => [], ...stack } as never,
    secrets: { get: () => ({}) } as never,
    settings: { get: () => ({ vpn: { provider: 'nordvpn' }, libraryRoot: null }) } as never,
    state: memState() as never,
    silent: new SilentEngines(Date.now, limit),
  });
  return app;
}

test("the engines card while Docker is slow: Core's own live phase, message and error over the containers as last seen, with when they were seen", async () => {
  let phase = 'idle';
  let slow = false;
  const containers = [{ service: 'sonarr', state: 'running' }];
  const app = await card({
    status: async () => (slow && (await wait(1500)), { phase, message: 'm', error: null, dockerRunning: true, containers }),
    statusOver: (view: object) => ({ phase, message: 'live message', error: null, ...view }),
    holds: () => (phase === 'ready' ? ['stop_everything'] : []),
  });
  try {
    const before = Date.now();
    assert.equal((await app.inject({ method: 'GET', url: '/api/stack/status' })).json().phase, 'idle');
    phase = 'ready';
    slow = true;
    const res = (await app.inject({ method: 'GET', url: '/api/stack/status' })).json();
    assert.equal(res.hostSilent, true);
    assert.equal(res.phase, 'ready', 'the phase is the one from before (Setup would start the engines on it)');
    assert.equal(res.message, 'live message');
    assert.deepEqual(res.holds, ['stop_everything']);
    assert.deepEqual(res.containers, containers);
    assert.ok(Date.parse(res.seenAt) >= before - 1000 && Date.parse(res.seenAt) <= Date.now(), `seenAt: ${res.seenAt}`);
  } finally {
    await app.close();
  }
});

test('the engines card and the VPN line give what was last seen only when the host is silent: any other error is the error, as before', async () => {
  let broken = false;
  const app = await card({
    status: async () => (broken ? Promise.reject(new Error('compose file unreadable')) : { phase: 'ready', dockerRunning: true, containers: [] }),
    statusOver: () => ({ phase: 'ready' }),
    vpnStatus: async () => (broken ? Promise.reject(new Error('settings unreadable')) : { enabled: true, connected: true, hostVpn: false }),
  });
  try {
    for (const url of ['/api/stack/status', '/api/vpn/status']) assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200);
    broken = true;
    for (const url of ['/api/stack/status', '/api/vpn/status']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 500, `${url}: ${res.body.slice(0, 100)}`);
    }
  } finally {
    await app.close();
  }
});

test("the VPN's line while the look inside its container is slow: the answer from before is marked `notKnown`, and the badge and Settings read the mark", async () => {
  let slow = false;
  const app = await card({ vpnStatus: async () => (slow ? (await wait(400), { enabled: true, connected: false, hostVpn: false }) : { enabled: true, connected: true, country: 'NL', hostVpn: false }) });
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/vpn/status' })).json().notKnown, undefined);
    slow = true;
    const res = (await app.inject({ method: 'GET', url: '/api/vpn/status' })).json();
    assert.deepEqual([res.connected, res.notKnown], [true, true]);
    // The page: both places that show the VPN's state say "not known" for the mark, not the old "connected".
    const web = path.join(import.meta.dirname, '..', '..', 'web', 'src');
    assert.match(fs.readFileSync(path.join(web, 'components/VpnBadge.tsx'), 'utf8'), /if \(error \|\| data\?\.notKnown\)/);
    assert.match(fs.readFileSync(path.join(web, 'pages/SettingsPage.tsx'), 'utf8'), /vpn\.error \|\| vpn\.data\?\.notKnown \? t\('offline\.unknownNow'\)/);
    assert.match(/export interface VpnStatus \{[^}]*\}/.exec(fs.readFileSync(path.join(web, 'api.ts'), 'utf8'))?.[0] ?? '', /notKnown\?: boolean/);
    // The answer that came late is the next one, as it is.
    await wait(450);
    slow = false;
    assert.equal((await app.inject({ method: 'GET', url: '/api/vpn/status' })).json().notKnown, undefined);
  } finally {
    await app.close();
  }
});

const healthParts = (stack: Record<string, unknown>) => ({
  stack: { status: async () => ({ phase: 'ready', error: null, containers: [] }), holds: () => [], ...stack } as never,
  settings: { get: () => ({ vpn: { provider: 'nordvpn' }, libraryRoot: null }) } as never,
  secrets: { get: () => ({}) } as never,
  state: memState() as never,
});

// (First of the health tests: the check keeps a good answer for a minute, for every caller in this file.)
test('the health route sends "a part got no answer" as a header and keeps it out of the list: a page of the version before would print the item\'s raw name', async () => {
  const app = await card({ status: async () => ({ phase: 'ready', error: null, containers: [] }), vpnStatus: () => new Promise(() => {}), engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }) }, 80);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/health/summary' });
    assert.equal(res.headers['x-cineharbor-not-known'], 'health');
    assert.ok(!res.json().some((i: { id: string }) => i.id === 'notKnown'));
    assert.ok(res.json().some((i: { id: string }) => i.id === 'engines'));
  } finally {
    await app.close();
  }
});

test("Home's health with a VPN whose look got no answer: never \"the VPN is down\", one line says a part got no answer, and such a check is not kept", async () => {
  const { buildHealth } = await import('../src/system/health.ts');
  const page = new SilentEngines(Date.now, 80);
  let calls = 0;
  const d = healthParts({ vpnStatus: () => (calls++, new Promise(() => {})), engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }) });
  const items = await buildHealth({ ...d, page }, 60_000);
  assert.equal(items.find((x) => x.id === 'vpn'), undefined, 'a VPN that gave no answer was said to be something');
  assert.deepEqual(items.find((x) => x.id === 'notKnown'), { id: 'notKnown', level: 'info' });
  assert.ok(items.some((x) => x.id === 'engines'), 'the parts that answered are there');
  // Not kept for the minute: the next look builds again (and is answered at once for the silent part).
  const again = await buildHealth({ ...d, page }, 60_000);
  assert.ok(again.some((x) => x.id === 'notKnown'));
  assert.equal(calls, 1);
  // Anybody else (the Telegram alerts) asks as before and is told what the manager says.
  const alerts = await buildHealth(healthParts({ vpnStatus: async () => ({ enabled: true, connected: false, hostVpn: false }), engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }) }), 0);
  assert.deepEqual(alerts.find((x) => x.id === 'vpn'), { id: 'vpn', level: 'error', params: { state: 'down' } });
  assert.equal(alerts.find((x) => x.id === 'notKnown'), undefined);
});

test('Home\'s health with the VPN down and its look slower than the page\'s limit: "not known" only until the late answer is in; the next look says the VPN is down', async () => {
  const { buildHealth } = await import('../src/system/health.ts');
  let now = 0;
  const page = new SilentEngines(() => now, 100);
  const d = healthParts({ vpnStatus: async () => (await wait(350), { enabled: true, connected: false, hostVpn: false }), engines: () => ({ qbit: { torrents: async () => [] }, prowlarr: { get: async () => [] } }) });
  const first = await buildHealth({ ...d, page }, 0);
  assert.ok(first.some((x) => x.id === 'notKnown') && !first.some((x) => x.id === 'vpn'));
  await wait(400); // the late answer ("down") came
  for (let look = 0; look < 2; look++) {
    now += 60_000; // Home asks once a minute
    const next = await buildHealth({ ...d, page }, 0);
    assert.deepEqual(next.find((x) => x.id === 'vpn'), { id: 'vpn', level: 'error', params: { state: 'down' } }, `look ${look}`);
    assert.equal(next.find((x) => x.id === 'notKnown'), undefined);
    await wait(400);
  }
});

test("Home's health asks the VPN's container and the download program side by side: both silent cost one limit, not one after another", async () => {
  const { buildHealth } = await import('../src/system/health.ts');
  const page = new SilentEngines(Date.now, 300);
  const d = healthParts({ vpnStatus: () => new Promise(() => {}), engines: () => ({ qbit: { torrents: (ms: number) => timeout(ms) }, prowlarr: { get: (_p: string, ms: number) => timeout(ms) } }) });
  const t0 = Date.now();
  await buildHealth({ ...d, page }, 0);
  assert.ok(Date.now() - t0 < 2 * 300 + 150, `took ${Date.now() - t0} ms with a limit of 300 ms`);
});

