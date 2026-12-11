import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { execSync } from 'node:child_process';

// Nov 19, 0.9.280 on the owner's Mac (OrbStack's helper at about half a processor, Plex transcoding): the pages
// still waited five seconds, one after another (quiet-all, the VPN's line, Home's health, the library disks), and
// the placement of a film on its page answered 400 after thirty. Five seconds is the page limit (engines/quick.ts
// QUICK_MS, the Stop everything card's own wait, the disks' list wait): each of them waited it out on a slow call
// behind it. The calls, and what each now does:
// - Docker's view (`docker info` + `docker compose ps`), read by about thirty timers and by the pages: shared only
//   for ten seconds from when it BEGAN, so a view that takes seconds is shared for a moment and everybody after it
//   waits for the next one; and `docker compose ps` had docker's default limit of five minutes.
// - The VPN's look: three programs one after another (the Mac's VPN list, docker inspect, docker exec; the port is now read with docker cp), every caller
//   its own.
// - The engines' whole libraries for the disks' list: the call was cut at the page's five seconds, so an engine that
//   takes six never gave the list a fresh answer at all.
// - The disks that are not mounted: the answer of a read that outlived a later look was thrown away.
// - A title's disk on its page: the films' engine with the client's thirty seconds, and any error answered 400.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-sharedwaits-'));
const calls = path.join(tmp, 'calls');
const slowFile = path.join(tmp, 'slow');
const hangCompose = path.join(tmp, 'hang-compose');
// compose ps runs its work in a child of the docker program (as the compose plugin does): `sleep 47.5`.
const childHang = path.join(tmp, 'child-hang');
// The VPN's port file, given by `docker cp` as a tar stream (no program started inside the container).
const portDir = path.join(tmp, 'gluetun');
fs.mkdirSync(portDir);
fs.writeFileSync(path.join(portDir, 'forwarded_port'), '51413\n');
// A stand-in docker: every command is written down and takes `slow` seconds (0.6 unless the file says otherwise).
fs.writeFileSync(
  path.join(tmp, 'docker'),
  `#!/bin/sh
echo "$*" >> "${calls}"
S=0.6; [ -e "${slowFile}" ] && S=$(cat "${slowFile}")
case "$*" in
  *compose*ps*) [ -e "${childHang}" ] && sleep 47.5; [ -e "${hangCompose}" ] && sleep 30; sleep $S; echo '[{"Service":"radarr","State":"running","Health":""}]' ;;
  *compose*stop*) sleep $S; echo ok ;;
  info*) sleep $S; echo ok ;;
  inspect*) sleep $S; echo healthy ;;
  *cp*forwarded_port*) sleep $S; tar -c -C "${portDir}" forwarded_port ;;
  *wget*) sleep $S; echo '{"ip":"10.0.0.1","country":"NO"}' ;;
  *) echo ok ;;
esac
`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-sharedwaits-data-'));
const { COMPOSE_FILE } = await import('../src/stack/layout.ts');
fs.mkdirSync(path.dirname(COMPOSE_FILE), { recursive: true });
fs.writeFileSync(COMPOSE_FILE, '{}');
const { StackManager } = await import('../src/stack/manager.ts');
const { QuietAll } = await import('../src/system/quietall.ts');
const { LibraryDisks } = await import('../src/system/librarydisks.ts');
const { diskRoutes } = await import('../src/routes/disks.ts');
const { KeptAnswers } = await import('../src/engines/kept.ts');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const took = async <V>(work: () => Promise<V>): Promise<[V, number]> => {
  const t = Date.now();
  const v = await work();
  return [v, Date.now() - t];
};
const asked = (what: RegExp) => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter((l) => what.test(l)).length : 0);
const reset = () => {
  fs.rmSync(calls, { force: true });
  fs.rmSync(slowFile, { force: true });
  fs.rmSync(hangCompose, { force: true });
  fs.rmSync(childHang, { force: true });
};

type SM = {
  status: () => Promise<{ phase: string; dockerRunning: boolean; containers: { service: string }[]; containersNotKnown?: boolean }>;
  stop: () => Promise<void>;
  statusSoon: () => Promise<{ phase: string; containers: { service: string }[]; containersNotKnown?: boolean }>;
  vpnStatus: () => Promise<{ connected: boolean; forwardedPort?: number | null }>;
  viewFreshMs: number;
  viewComposeMs: number;
};
const manager = (vpn = 'none') =>
  new StackManager({ get: () => ({ vpn: { provider: vpn } }) } as never, { get: () => ({}) } as never) as unknown as SM;

test("a look at docker is shared for its ten seconds counted from when it ENDED: a slow view is not followed at once by another", async () => {
  reset();
  const sm = manager();
  sm.viewFreshMs = 1_000;
  fs.writeFileSync(slowFile, '0.7');
  await sm.status();
  const views = asked(/^info/);
  // The view took 1.4 s (more than its window counted from its start): the next reader right after it shares it.
  const [, ms] = await took(() => sm.status());
  assert.ok(ms < 200, `the next reader waited ${ms} ms for a new view`);
  assert.equal(asked(/^info/), views, 'a new view was asked at once');
});

test('the list of the engines\' containers has a limit of its own: a docker that hangs on it does not hold every reader for five minutes', async () => {
  reset();
  const sm = manager();
  sm.viewComposeMs = 800;
  fs.writeFileSync(slowFile, '0.1');
  fs.writeFileSync(hangCompose, '');
  const [, ms] = await took(() => sm.status());
  assert.ok(ms < 3_000, `took ${ms} ms`);
});

const leftBehind = () => Number(execSync("pgrep -fc 'slee[p] 47.5' || true").toString().trim());

test('a list of the containers given up at its limit leaves nothing running behind it: the docker program\'s own children end with it', async () => {
  reset();
  execSync("pkill -f 'slee[p] 47.5' || true");
  const sm = manager();
  sm.viewComposeMs = 300;
  sm.viewFreshMs = 0;
  fs.writeFileSync(slowFile, '0.05');
  fs.writeFileSync(childHang, '');
  for (let i = 0; i < 3; i++) await sm.status();
  await wait(200);
  const left = leftBehind();
  execSync("pkill -f 'slee[p] 47.5' || true");
  assert.equal(left, 0, `${left} process(es) left running`);
});

test('a list of the containers that got no answer reads as "not known", never as "docker runs nothing"; a page keeps the view from before', async () => {
  reset();
  const sm = manager();
  sm.viewFreshMs = 0;
  sm.viewComposeMs = 400;
  fs.writeFileSync(slowFile, '0.05');
  await sm.status();
  fs.writeFileSync(hangCompose, '');
  const st = await sm.status();
  assert.equal(st.containersNotKnown, true);
  const page = await sm.statusSoon();
  assert.deepEqual(page.containers.map((c) => c.service), ['radarr'], 'the page was shown "no containers"');
  assert.equal(page.containersNotKnown, undefined);
});

test('a view begun while the engines were being stopped is not shown to a page once the stop ended', async () => {
  reset();
  const sm = manager();
  sm.viewFreshMs = 0;
  fs.writeFileSync(slowFile, '0.4');
  await sm.status();
  const stopping = sm.stop();
  await wait(50);
  // A view begun in the middle of the stop (half the containers down), ended before it.
  fs.writeFileSync(slowFile, '0.05');
  await sm.status();
  await stopping;
  const views = asked(/^info/);
  await sm.statusSoon();
  assert.equal(asked(/^info/), views + 1, 'the page was given the view from the middle of the stop');
});

test("a page's look at the engines gets the view of a moment ago at once while a new one is asked, with Core's own phase live over it", async () => {
  reset();
  const sm = manager();
  sm.viewFreshMs = 100;
  fs.writeFileSync(slowFile, '0.1');
  await sm.status();
  await wait(150);
  fs.writeFileSync(slowFile, '3');
  const [st, ms] = await took(() => sm.statusSoon());
  assert.ok(ms < 300, `the page waited ${ms} ms`);
  assert.deepEqual(st.containers.map((c) => c.service), ['radarr']);
  // Everything that acts still reads the view itself (status), and waits for it.
  const [, slow] = await took(() => sm.status());
  assert.ok(slow > 1_000, `status() did not wait for a fresh view (${slow} ms)`);
});

test("the VPN's look asks its three questions side by side, and two callers at the same moment share one look", async () => {
  reset();
  const sm = manager('nordvpn');
  fs.writeFileSync(slowFile, '0.6');
  const [both, ms] = await took(() => Promise.all([sm.vpnStatus(), sm.vpnStatus()]));
  assert.equal(both[0].connected, true);
  assert.equal(both[0].forwardedPort, 51413);
  // One after another: inspect, the address look, the port = 1.8 s and more. Side by side: two steps, 1.2 s.
  assert.ok(ms < 1_650, `took ${ms} ms`);
  assert.equal(asked(/^inspect/), 1, 'each caller asked docker for itself');
});

test("Stop everything's card does not wait on a slow look at docker when the engines were seen a moment ago", async () => {
  const mem = new Map<string, unknown>([['quiet.all', { phase: 'idle' }]]);
  const stack = {
    holds: () => [],
    status: () => new Promise(() => {}),
    statusSoon: async () => ({ phase: 'ready' }),
    engines: () => ({ qbit: { torrents: async () => [] } }),
  };
  const q = new QuietAll(stack as never, { get: () => ({}) } as never, { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) } as never, () => {}, () => null);
  const [s, ms] = await took(() => q.status());
  assert.ok(ms < 1_000, `took ${ms} ms`);
  assert.equal(s.listNotKnown, undefined, 'the list was read');
});

// --- The library disks.

function disksRig(o: { items?: (kind: string, limitMs?: number) => Promise<unknown[]>; partitions?: () => Promise<unknown[]>; radarr?: (p: string, limitMs?: number) => Promise<unknown> }) {
  const mem = new Map<string, unknown>();
  const state = { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const settings = { get: () => ({ libraryRoot: '/srv/library/CineHarbor', libraryDisks: [] }) };
  const radarr = { get: (p: string, limitMs?: number) => (o.radarr ?? (async () => ({ id: 7, path: '/data/Movies/Film 7', sizeOnDisk: 1e9 })))(p, limitMs) };
  const stack = { holds: () => [], refusesLibraryDisk: () => false, rememberedDisks: () => [], diskWait: () => null, engines: () => ({ radarr, sonarr: radarr }) };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as unknown as Record<string, unknown>, {
    items: (kind: string, limitMs?: number) => (o.items ?? (async () => []))(kind, limitMs),
    listDisks: async () => [{ mountPoint: '/srv/library', name: 'library', availableBytes: 1e12, sizeBytes: 2e12, external: false }],
    hardlinks: () => null,
    unmountedWaitMs: 80,
    partitions: () => (o.partitions ?? (async () => []))(),
    mounted: () => true,
  });
  return d;
}
const film = (id: number) => ({ id, title: `Film ${id}`, path: `/data/Movies/Film ${id}`, sizeOnDisk: 1e9 });

test("the library disks' list with an engine that takes longer than the page's wait: within a second from what it said before, and its late answer is the next look's", async () => {
  let ms = 0;
  let films = [film(1)];
  const d = disksRig({ items: async (kind, limitMs = 0) => (await wait(Math.min(ms, limitMs)), ms > limitMs ? Promise.reject(Object.assign(new Error('late'), { name: 'TimeoutError' })) : kind === 'movie' ? films : []) });
  assert.equal((await d.list()).disks[0].movies, 1);
  // Now the engine takes six seconds (more than the page's five): the list does not wait for it.
  ms = 6_000;
  films = [film(1), film(2)];
  const [list, t] = await took(() => d.list());
  assert.ok(t < 1_500, `took ${t} ms`);
  assert.equal(list.disks[0].movies, 1, 'what it said before');
  assert.equal(list.itemsNotKnown, true);
  await wait(6_300);
  const next = await d.list();
  assert.equal(next.disks[0].movies, 2, 'the answer that came late is the next look\'s');
});

const unmountedPart = (uuid: string) => ({ device: 'disk8s2', name: 'Spare', uuid, mountPoint: null, sizeBytes: 1e12, fsType: 'exfat', fsName: 'ExFAT', content: 'Microsoft Basic Data', apfsStore: false });

test('the disks that are not mounted: the answer of a slow read is kept although a later look started another read', async () => {
  let n = 0;
  const d = disksRig({ partitions: () => (++n === 1 ? wait(300).then(() => [unmountedPart('V-ONE')]) : new Promise(() => {})) });
  await d.unmountedForPage();
  // The Mac is slow: the read is still out when its fifteen seconds of sharing are over, and a look starts another.
  (d as unknown as { unmountedRead: { at: number } }).unmountedRead.at -= 16_000;
  await d.unmountedForPage();
  await wait(350);
  const [list, ms] = await took(() => d.unmountedForPage());
  assert.ok(ms < 50, `took ${ms} ms`);
  assert.deepEqual(list.map((x) => x.uuid), ['V-ONE']);
});

test("a title's disk on its page: an engine that never answers is said within the page's limit as \"not answering\" (503), never 400 after thirty seconds; once known, it is given at once from before", async () => {
  let silent = true;
  const d = disksRig({
    radarr: (_p, limitMs = 30_000) =>
      silent ? new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), limitMs)) : Promise.resolve({ id: 7, path: '/data/Movies/Film 7', sizeOnDisk: 1e9 }),
  });
  const app = Fastify();
  await app.register(diskRoutes, { disks: d as never, state: { get: () => null, set: () => {} } as never, kept: new KeptAnswers(Date.now, { staleAfterMs: 0, quietGapMs: 0 }) });
  try {
    const [first, ms] = await took(() => app.inject({ method: 'GET', url: '/api/library-disks/item?kind=movie&id=7' }));
    assert.ok(ms < 6_500, `took ${ms} ms`);
    assert.equal(first.statusCode, 503);
    assert.equal(first.json().error, 'engines_unavailable');
    silent = false;
    assert.equal((await app.inject({ method: 'GET', url: '/api/library-disks/item?kind=movie&id=7' })).json().disk, 'main');
    silent = true;
    const [again, ms2] = await took(() => app.inject({ method: 'GET', url: '/api/library-disks/item?kind=movie&id=7' }));
    assert.ok(ms2 < 2_000, `took ${ms2} ms`);
    assert.equal(again.json().disk, 'main');
    assert.equal(again.json().stale, true);
  } finally {
    await app.close();
  }
});

test('the engines card whose list of the containers got no answer shows them as last seen, said as such, never as none', async () => {
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const { SilentEngines } = await import('../src/engines/quick.ts');
  let known = true;
  const seen = [{ service: 'made-up-engine', state: 'running', health: '' }];
  const stack = {
    status: async () => (known ? { phase: 'ready', dockerRunning: true, containers: seen } : { phase: 'ready', dockerRunning: true, containers: [], containersNotKnown: true }),
    statusOver: (v: object) => ({ phase: 'ready', ...v }),
    holds: () => [],
  };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: {} as never, silent: new SilentEngines(), kept: new KeptAnswers(Date.now, { quietGapMs: 0 }) });
  try {
    await app.inject({ method: 'GET', url: '/api/stack/status' });
    known = false;
    const res = (await app.inject({ method: 'GET', url: '/api/stack/status' })).json();
    assert.deepEqual(res.containers, seen);
    assert.equal(res.listNotKnown, true, 'said as the list that did not come back');
    assert.equal(res.hostSilent, undefined, 'not said as a host that does not answer: it answered');
    assert.equal(typeof res.seenAt, 'string');
    // The next look, from the memory of the route (its refresh failed the same way): the same words.
    const again = (await app.inject({ method: 'GET', url: '/api/stack/status' })).json();
    assert.deepEqual([again.listNotKnown, again.hostSilent], [true, undefined]);
  } finally {
    await app.close();
  }
});

test('the engines card whose very first list of the containers got no answer says the list is not known right now, not "no engines"', async () => {
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const { SilentEngines } = await import('../src/engines/quick.ts');
  const stack = {
    status: async () => ({ phase: 'ready', dockerRunning: true, containers: [], containersNotKnown: true }),
    statusOver: (v: object) => ({ phase: 'ready', ...v }),
    holds: () => [],
  };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: {} as never, silent: new SilentEngines(), kept: new KeptAnswers(Date.now, { quietGapMs: 0 }) });
  try {
    const res = (await app.inject({ method: 'GET', url: '/api/stack/status' })).json();
    assert.equal(res.listNotKnown, true);
    assert.equal(res.seenAt, undefined);
    // The page: a sentence of its own, in both languages.
    const web = path.join(import.meta.dirname, '..', '..', 'web', 'src');
    assert.match(fs.readFileSync(path.join(web, 'components/EnginesPanel.tsx'), 'utf8'), /s\.listNotKnown/);
    for (const f of ['i18n/en.ts', 'i18n/he.ts']) assert.match(fs.readFileSync(path.join(web, f), 'utf8'), /listNotKnown: '/);
  } finally {
    await app.close();
  }
});
