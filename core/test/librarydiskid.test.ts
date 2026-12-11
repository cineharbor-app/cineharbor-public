// The library disk is known by its volume id: another disk that comes up at the library's path is never
// taken for it (made-up names and ids throughout).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A stand-in docker that answers at once and writes down every command it was given.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-diskid-'));
const calls = path.join(tmp, 'docker-calls.txt');
// With the file `reject-long` there, it refuses a compose file in the long form, as a docker host might (made-up words).
const rejectLong = path.join(tmp, 'reject-long');
// With the file `fail-up` there, an "up" whose last word is the engine named in it fails (a host that stalls on it).
const failUp = path.join(tmp, 'fail-up');
fs.writeFileSync(
  path.join(tmp, 'docker'),
  `#!/bin/sh\necho "$*" >> '${calls}'\nif [ -f '${failUp}' ] && [ "$1" = compose ] && echo "$*" | grep -q " up .* $(cat '${failUp}')$"; then echo 'made-up: the host did not answer' >&2; exit 1; fi\nif [ -f '${rejectLong}' ] && [ "$1" = compose ] && echo "$*" | grep -q ' up ' && grep -q create_host_path "$3"; then echo 'Error response from daemon: invalid mount config for type "bind": bind source path does not exist' >&2; exit 1; fi\necho ok\n`,
  { mode: 0o755 },
);
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');

const ROOT = '/Volumes/Library/CineHarbor';
const MOUNT = '/Volumes/Library';
const docker = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);

/** Sonarr, Radarr and Prowlarr that answer what provisioning asks (nothing in them). */
async function fakeEngines() {
  const { ArrClient } = await import('../src/engines/arr.ts');
  const fake = () => {
    const c = {
      baseUrl: 'http://127.0.0.1:1',
      status: async () => ({ version: '1' }),
      get: async (p: string): Promise<unknown> => {
        if (p === '/appprofile') return [{ id: 1, name: 'Standard', minimumSeeders: 3 }];
        if (p === '/tag') return [];
        if (p === '/qualityprofile/schema') return { items: [] };
        if (p.endsWith('/schema')) return ['QBittorrent', 'FlareSolverr', 'Http', 'Sonarr', 'Radarr', 'PlexServer'].map((implementation) => ({ implementation, configContract: 'x', fields: [], name: '' }));
        if (/^\/customformat\/\d+$/.test(p)) return { specifications: [] };
        if (p.startsWith('/queue')) return { records: [] };
        if (/^\/(rootfolder|downloadclient|indexerProxy|applications|customformat|qualityprofile|notification|indexerstatus|indexer)$/.test(p)) return [];
        return {};
      },
      post: async () => ({ id: 1 }),
      put: async () => ({ id: 1 }),
      delete: async () => undefined,
      upsertProvider: undefined as unknown,
    };
    c.upsertProvider = ArrClient.prototype.upsertProvider.bind(c as never);
    return c;
  };
  return { sonarr: fake(), radarr: fake(), prowlarr: fake(), qbit: { version: async () => '5', setPreferences: async () => {}, preferences: async () => ({}) } };
}

type Move = { phase: string; source?: string; targetUuid?: string; sourceUuid?: string };
type SM = {
  phase: string;
  error: string | null;
  log: (m: string) => void;
  applyAndWait: () => Promise<void>;
  apply: () => void;
  running: Promise<void> | null;
  checkDisks: () => Promise<void>;
  status: () => Promise<{ phase: string; diskChanged?: { root: string; name: string; uuid: string | null; sizeBytes: number; usedBytes: number; holdsLibrary: boolean } | null; diskUnknownCopy?: boolean; diskLookChurn?: { name: string; times: number }[] }>;
  lookReport: () => { root: string; now: { dev: number; ino: number; birthtimeMs: number } | null; kept: { dev: string; uuid: string; at: number } | null; keptTimes: number }[];
  adoptDisk: (root: string, uuid: string) => Promise<void>;
  engines: () => unknown;
  configureSubtitles: () => Promise<void>;
  syncForwardedPort: () => Promise<void>;
  restoreDiskName: () => Promise<null>;
  diskInfo: (id: string) => Promise<{ mountPoint: string | null; uuid: string | null; name: string | null }>;
  mounted: (p: string) => boolean;
  devOf: (p: string) => string;
  disksNow: () => Promise<unknown[]>;
  moveRecord: () => Move | null;
  copiesMounted: () => string[];
  state: { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void } | null;
};

/**
 * A StackManager whose library is at /Volumes/Library/CineHarbor. `world` is what the Mac says: the id of the
 * volume mounted there (null: the Mac's tool did not answer), the library's folders on it, the stored record
 * of a library move. Folders made on the disk are written down, never made.
 */
async function make(
  t: TestContext,
  world: {
    uuid: (string | null)[] | string | null;
    folders?: string[];
    known?: string | null;
    move?: Move | null;
    dev?: string;
    /** Other library disks (roots), their ids on file, and what the Mac says per mount (overrides `uuid` there). */
    extras?: string[];
    extraKnown?: Record<string, string>;
    byMount?: Record<string, (string | null)[]>;
    /** The id files cannot be written (a permissions fault on those files alone). */
    writeFails?: boolean;
    /** Copies of a library on other mounted disks (the old disk of a library move). */
    copies?: string[];
    /** The state store (a Map shared between managers is a restart of Core; null: none set). */
    store?: Map<string, unknown> | null;
    /** The state store cannot be written. */
    storeFails?: boolean;
  },
) {
  const { StackManager } = await import('../src/stack/manager.ts');
  const { STACK_DIR, COMPOSE_FILE } = await import('../src/stack/layout.ts');
  fs.mkdirSync(STACK_DIR, { recursive: true });
  fs.rmSync(calls, { force: true });
  // The engines' file from an earlier start (the engines may be running).
  fs.writeFileSync(COMPOSE_FILE, JSON.stringify({ services: { qbittorrent: {}, sonarr: {}, cloudflared: {} } }));
  const file = path.join(STACK_DIR, 'library-disk.json');
  if (world.known) fs.writeFileSync(file, JSON.stringify({ root: ROOT, uuid: world.known }));
  else fs.rmSync(file, { force: true });
  const xfile = path.join(STACK_DIR, 'extra-disks.json');
  if (world.extraKnown) fs.writeFileSync(xfile, JSON.stringify(world.extraKnown));
  else fs.rmSync(xfile, { force: true });
  if (world.writeFails) {
    const realWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', ((p: string, d: unknown, o?: unknown) => {
      if ([file, xfile].includes(String(p))) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'\nsecond line`), { code: 'EACCES' });
      return realWrite(p, d as never, o as never);
    }) as never);
  }
  const made: string[] = [];
  const realMkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', ((p: string, o?: fs.MakeDirectoryOptions) => (String(p).startsWith('/Volumes/') ? void made.push(String(p)) : realMkdir(p, o))) as never);
  const realExists = fs.existsSync;
  const folders = world.folders ?? [];
  t.mock.method(fs, 'existsSync', (p: string) => (String(p).startsWith('/Volumes/') ? folders.includes(String(p)) : realExists(p)));
  const realReaddir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', ((p: string, o?: unknown) => (String(p).startsWith('/Volumes/') ? (folders.includes(String(p)) ? ['A Film (2001)'] : []) : realReaddir(p, o as never))) as never);
  const engines = await fakeEngines();
  const extras = (world.extras ?? []).map((root, i) => ({ slug: `x${i}`, name: root.split('/')[2], root }));
  let st = { setupComplete: true, libraryRoot: ROOT, libraryDisks: extras as { slug: string; name: string; root: string }[], vpn: { provider: 'none' }, devices: [] };
  let sec = { sonarrApiKey: 's', radarrApiKey: 'r', prowlarrApiKey: 'p' };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  const sm = new StackManager(settings as never, { get: () => sec, set: (p: Partial<typeof sec>) => void (sec = { ...sec, ...p }) } as never) as unknown as SM;
  const asked: string[] = [];
  const answers = Array.isArray(world.uuid) ? [...world.uuid] : null;
  const w = { uuid: world.uuid, move: world.move ?? null, dev: world.dev ?? 'd1', copies: world.copies ?? [], byMount: Object.fromEntries(Object.entries(world.byMount ?? {}).map(([k, v]) => [k, [...v]])) as Record<string, (string | null)[]> };
  sm.engines = () => engines;
  sm.configureSubtitles = async () => {};
  sm.syncForwardedPort = async () => {};
  sm.restoreDiskName = async () => null;
  sm.mounted = () => true;
  sm.diskInfo = async (id) => {
    asked.push(id);
    const own = w.byMount[id];
    const uuid = own ? (own.length > 1 ? own.shift()! : own[0]) : answers ? (answers.length > 1 ? answers.shift()! : answers[0]) : (w.uuid as string | null);
    return { mountPoint: uuid ? id : null, uuid, name: uuid ? id.split('/')[2] : null };
  };
  sm.devOf = (r) => (r === ROOT ? w.dev : `x-${r}`);
  sm.copiesMounted = () => w.copies;
  sm.disksNow = async () => [{ device: '/dev/disk9s1', mountPoint: MOUNT, name: 'Library', sizeBytes: 24e12, usedBytes: 3e12, availableBytes: 21e12, external: true, libraryRoot: ROOT, fsType: 'hfs', readOnly: false }];
  sm.moveRecord = () => w.move;
  const store = world.store === undefined ? new Map<string, unknown>() : world.store;
  const writes: string[] = [];
  sm.state = store && {
    get: <T>(k: string) => (store.has(k) ? (structuredClone(store.get(k)) as T) : null),
    set: (k: string, v: unknown) => {
      if (world.storeFails) throw new Error('SQLITE_READONLY: attempt to write a readonly database');
      // The writes of the disks' looks: the subtitle engine's record that follows each start (its name on Wizdom) is not one.
      if (k !== 'subtitles.wizdomName') writes.push(k);
      store.set(k, structuredClone(v));
    },
  };
  const logs: string[] = [];
  const log = sm.log;
  sm.log = (m) => {
    logs.push(m);
    log(m);
  };
  const known = () => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { uuid: string }).uuid : null);
  const extraKnown = () => (fs.existsSync(xfile) ? (JSON.parse(fs.readFileSync(xfile, 'utf8')) as Record<string, string>) : null);
  return { sm, made, asked, known, extraKnown, logs, w, settings, engines, store, writes };
}

const LIB_FOLDERS = [`${ROOT}/.downloads`, `${ROOT}/Movies`];

test('the same library disk starts the engines as before, and its id on file stays', async (t) => {
  const { sm, made, known } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.ok(made.includes(`${ROOT}/Movies`));
  assert.ok(docker().some((l) => / up /.test(l)));
  assert.equal(known(), 'VOL-A');
});

test('another disk at the library\'s path is not written to, the engines do not start, and the id on file stays', async (t) => {
  const { sm, made, known } = await make(t, { uuid: 'VOL-B', known: 'VOL-A' });
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.deepEqual(made, [], 'no folder made on that disk');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started');
  assert.ok(docker().some((l) => / stop/.test(l)), 'engines left running on a disk that is not the library');
  assert.equal(known(), 'VOL-A');
  // The screen is told what is there instead.
  const changed = (await sm.status()).diskChanged;
  assert.deepEqual(changed, { root: ROOT, name: 'Library', uuid: 'VOL-B', sizeBytes: 24e12, usedBytes: 3e12, holdsLibrary: false });
});

test('a library disk whose id the Mac cannot read right now starts when the library\'s folders are on it, and does not without them', async (t) => {
  const there = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS });
  await there.sm.applyAndWait();
  assert.equal(there.sm.phase, 'ready');
  assert.equal(there.known(), 'VOL-A');
  t.mock.restoreAll();
  const empty = await make(t, { uuid: null, known: 'VOL-A', folders: [] });
  await assert.rejects(() => empty.sm.applyAndWait(), /library_disk_changed: Library/);
  assert.deepEqual(empty.made, [], 'a folder made on a disk that cannot be told');
  assert.ok(!docker().some((l) => / up /.test(l)));
});

test('a first start with a library disk remembers which disk it is', async (t) => {
  const { sm, known } = await make(t, { uuid: 'VOL-A', known: null });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.equal(known(), 'VOL-A');
});

test('the target of a library move is taken for the library disk during the switch and after it; no other disk is', async (t) => {
  for (const phase of ['switching', 'done']) {
    t.mock.restoreAll();
    const { sm, known } = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase, source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' } });
    await sm.applyAndWait();
    assert.equal(sm.phase, 'ready', phase);
    assert.equal(known(), 'VOL-NEW', phase);
  }
  // Another disk during the switch, or the move's target before its switch: refused.
  for (const [phase, uuid] of [['switching', 'VOL-OTHER'], ['copied', 'VOL-NEW'], ['copying', 'VOL-NEW']]) {
    t.mock.restoreAll();
    const { sm, known, made } = await make(t, { uuid, known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase, source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' } });
    await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/, `${phase} ${uuid}`);
    assert.equal(known(), 'VOL-OLD');
    assert.deepEqual(made, []);
  }
});

test('a second start after the handover of a library move is the ordinary case, also once the move is put away', async (t) => {
  const first = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' } });
  await first.sm.applyAndWait();
  t.mock.restoreAll();
  // (make() keeps the file when `known` is what the first start wrote.)
  const second = await make(t, { uuid: 'VOL-NEW', known: first.known(), folders: LIB_FOLDERS, move: { phase: 'idle' } });
  await second.sm.applyAndWait();
  assert.equal(second.sm.phase, 'ready');
  assert.equal(second.known(), 'VOL-NEW');
  // The old disk back at the library's path (the new one away) is now the other disk.
  t.mock.restoreAll();
  const old = await make(t, { uuid: 'VOL-OLD', known: 'VOL-NEW', folders: LIB_FOLDERS, move: { phase: 'idle' } });
  await assert.rejects(() => old.sm.applyAndWait(), /library_disk_changed/);
});

test('the owner makes the disk at the library\'s path the library disk only with the id the screen showed', async (t) => {
  const { sm, known, w } = await make(t, { uuid: 'VOL-B', known: 'VOL-A' });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  // The screen showed VOL-B, and meanwhile yet another disk took the path: refused, nothing remembered.
  w.uuid = 'VOL-C';
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-B'), /not_that_disk/);
  assert.equal(known(), 'VOL-A');
  // Not a library disk at all: refused.
  await assert.rejects(() => sm.adoptDisk('/Volumes/Elsewhere/CineHarbor', 'VOL-C'), /disk_not_found/);
  // The disk the screen showed: remembered, and the engines start on it.
  await sm.adoptDisk(ROOT, 'VOL-C');
  assert.equal(known(), 'VOL-C');
  while (sm.running) await sm.running.catch(() => {});
  assert.equal(sm.phase, 'ready');
});

test('the owner\'s choice is a route that answers at once and says why it was refused', async () => {
  const Fastify = (await import('fastify')).default;
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const seen: string[] = [];
  const stack = {
    adoptDisk: async (root: string, uuid: string) => {
      seen.push(`${root}=${uuid}`);
      if (uuid !== 'VOL-B') throw new Error('not_that_disk');
    },
  };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: { get: () => ({}) } as never, settings: { get: () => ({}) } as never });
  const ok = await app.inject({ method: 'POST', url: '/api/stack/adopt-disk', payload: { root: ROOT, uuid: 'VOL-B' } });
  assert.equal(ok.statusCode, 200);
  const no = await app.inject({ method: 'POST', url: '/api/stack/adopt-disk', payload: { root: ROOT, uuid: 'VOL-C' } });
  assert.equal(no.statusCode, 409);
  assert.equal(no.json().error, 'not_that_disk');
  assert.deepEqual(seen, [`${ROOT}=VOL-B`, `${ROOT}=VOL-C`]);
  await app.close();
});

test('the minute check stops the engines when another disk takes the library\'s path, and does not ask the Mac every minute', async (t) => {
  const { sm, asked, w, known } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS });
  await sm.applyAndWait();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const before = asked.length;
  for (let i = 0; i < 5; i++) {
    now += 60_000;
    await sm.checkDisks();
  }
  assert.equal(asked.length, before, 'the Mac was asked every minute although nothing changed');
  // Half an hour later it is asked once more.
  now += 30 * 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 1);
  // Another disk comes up there (another device number): asked at once, and the engines are stopped.
  fs.rmSync(calls, { force: true });
  w.uuid = 'VOL-B';
  w.dev = 'd2';
  now += 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 2);
  assert.ok(docker().some((l) => / stop/.test(l)), 'the engines kept running on another disk');
  while (sm.running) await sm.running.catch(() => {});
  assert.equal(sm.phase, 'error');
  assert.match(sm.error ?? '', /^library_disk_changed: Library/);
  assert.equal(known(), 'VOL-A');
});

test('an install as the owner\'s is today (the id on file is the disk at the library\'s path, the library move says done) starts with no refusal, also when the Mac\'s tool fails once', async (t) => {
  const move = { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' };
  const { sm, known, logs } = await make(t, { uuid: [null, 'VOL-NEW'], known: 'VOL-NEW', folders: LIB_FOLDERS, move });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.equal(known(), 'VOL-NEW');
  assert.ok(!logs.some((l) => /not the library disk|another disk/i.test(l)), logs.join('\n'));
  // The minute check, with the tool failing again on its next look: no stop.
  fs.rmSync(calls, { force: true });
  let now = Date.now() + 31 * 60_000;
  t.mock.method(Date, 'now', () => now);
  const answers = [null, 'VOL-NEW'];
  sm.diskInfo = async (id) => ({ mountPoint: id, uuid: answers.shift() ?? 'VOL-NEW', name: 'Library' });
  await sm.checkDisks();
  now += 31 * 60_000;
  await sm.checkDisks();
  assert.ok(!docker().some((l) => / stop/.test(l)), 'the engines were stopped on the owner\'s own disk');
  assert.equal(sm.phase, 'ready');
});

test('each start says in the log which case the library disk is: with hard links, what that means for seeding', async (t) => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const lib = path.join(tmp, 'library');
  fs.mkdirSync(lib, { recursive: true });
  const st = { setupComplete: true, libraryRoot: lib, libraryDisks: [], vpn: { provider: 'none' }, devices: [] };
  let sec = { sonarrApiKey: 's', radarrApiKey: 'r', prowlarrApiKey: 'p' };
  const sm = new StackManager({ get: () => st } as never, { get: () => sec, set: (p: Partial<typeof sec>) => void (sec = { ...sec, ...p }) } as never) as unknown as Omit<SM, 'status'> & { status: () => Promise<{ log: string[] }> };
  const engines = await fakeEngines();
  sm.engines = () => engines;
  sm.configureSubtitles = async () => {};
  sm.syncForwardedPort = async () => {};
  void t;
  await sm.applyAndWait();
  const log = (await sm.status()).log.join('\n');
  assert.match(log, /hard links/i);
  assert.match(log, /ratio 1 or 24 hours/);
});

test('the cleanup round does not act while the engines refuse another disk at the library\'s path', async () => {
  const { startStalledCleaner } = await import('../src/engines/stalled.ts');
  const touched: string[] = [];
  const stack = {
    status: async () => ({ phase: 'error', error: 'library_disk_changed: Library' }),
    engines: () => {
      touched.push('engines');
      return {};
    },
  };
  const stop = startStalledCleaner(stack as never, { get: () => ({ setupComplete: true, libraryRoot: ROOT }) } as never, (m) => touched.push(m), { intervalMs: 10 });
  await new Promise((r) => setTimeout(r, 60));
  stop();
  assert.deepEqual(touched, [], 'the cleanup round reached the engines with another disk at the library\'s path');
});

// ---------- Second pass: what must never stop a working install, and what must never run on a guess ----------

const OLD_COPY = '/Volumes/Library old/CineHarbor';
const XROOT = '/Volumes/Fast SSD/CineHarbor';
const XMOUNT = '/Volumes/Fast SSD';

/** Runs the timers that are due within `ms` and lets the start they began end. */
async function after(t: TestContext, sm: SM, ms: number) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  while (sm.running) await sm.running.catch(() => {});
}

test('an id file that cannot be written does not stop the start: on a first start the id is noted at the next start', async (t) => {
  const { sm, logs } = await make(t, { uuid: 'VOL-A', known: null, folders: LIB_FOLDERS, writeFails: true });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.ok(logs.some((l) => /^Could not note which disk is the library disk \(EACCES: permission denied, open '[^']*library-disk\.json'\): it will be noted at the next start$/.test(l)), logs.join('\n'));
  // Another library disk seen for the first time, with its file as faulty: the same.
  t.mock.restoreAll();
  const x = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, extras: [XROOT], byMount: { [XMOUNT]: ['VOL-X'] }, writeFails: true });
  await x.sm.applyAndWait();
  assert.equal(x.sm.phase, 'ready');
});

test('an id file that cannot be written does not stop the start at the handover of a library move', async (t) => {
  const { sm, logs, known } = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' }, writeFails: true });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.equal(known(), 'VOL-OLD', 'nothing could be written');
  assert.ok(logs.some((l) => /^Could not note which disk is the library disk \(EACCES[^\n]*\): it will be noted at the next start$/.test(l)), logs.join('\n'));
});

test('the old disk with a full copy at the library\'s path while the Mac\'s tool fails is not taken on its folders, and is tried again every minute', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The library disk is away; the old disk came up under its name, and the copy of the library is mounted too
  // (here: another disk with a copy; at the path, the folders of a copy).
  const { sm, made, logs } = await make(t, { uuid: null, known: 'VOL-NEW', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(made, [], 'a folder made on a disk that cannot be told');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started on a guess');
  assert.ok(docker().some((l) => / stop/.test(l)), 'engines left running on a disk that cannot be told');
  assert.ok(logs.some((l) => /checking again every minute/.test(l)));
  // A minute later it is asked again (still no answer: still refused).
  fs.rmSync(calls, { force: true });
  await after(t, sm, 60_000);
  assert.match(sm.error ?? '', /^library_disk_unknown: Library$/);
  assert.ok(!docker().some((l) => / up /.test(l)));
});

test('a library disk whose id cannot be read is taken on its folders as before when no other disk holds a copy of a library', async (t) => {
  const { sm } = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [] });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
});

test('the owner\'s install, with the old disk\'s copy mounted and the Mac\'s tool failing once at a start, starts at the next minute\'s look', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const move = { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' };
  const { sm, known } = await make(t, { uuid: [null, 'VOL-NEW'], known: 'VOL-NEW', folders: LIB_FOLDERS, move, copies: [OLD_COPY] });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_unknown/);
  await after(t, sm, 60_000);
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.equal(known(), 'VOL-NEW');
});

test('a running install whose half-hourly look gets no answer from the Mac (the same device) is not stopped, and is asked again the next minute', async (t) => {
  const { sm, asked, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  await sm.applyAndWait();
  let now = Date.now() + 31 * 60_000;
  t.mock.method(Date, 'now', () => now);
  fs.rmSync(calls, { force: true });
  w.uuid = null;
  const before = asked.length;
  await sm.checkDisks();
  assert.equal(asked.length, before + 1);
  assert.ok(!docker().some((l) => / stop/.test(l)), 'the engines were stopped on the owner\'s own disk');
  assert.equal(sm.phase, 'ready');
  // Settled for this device: asked again a minute later, and once it answers, left alone for half an hour.
  w.uuid = 'VOL-A';
  now += 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 2);
  now += 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 2);
  assert.equal(sm.phase, 'ready');
});

test('a running install whose device changed, with a copy of a library mounted and no id from the Mac, is stopped and starts again by itself once the id is the library disk\'s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  await sm.applyAndWait();
  fs.rmSync(calls, { force: true });
  w.uuid = null;
  w.dev = 'd2';
  await sm.checkDisks();
  assert.ok(docker().some((l) => / stop/.test(l)), 'the engines kept running on a guess');
  while (sm.running) await sm.running.catch(() => {});
  assert.match(sm.error ?? '', /^library_disk_unknown: Library$/);
  w.uuid = 'VOL-A';
  await after(t, sm, 60_000);
  assert.equal(sm.phase, 'ready', sm.error ?? '');
});

test('a running install whose device changed and whose id cannot be read goes on on its folders when no copy of a library is mounted and no look was kept', async (t) => {
  // Started while the Mac did not answer (taken on its folders): no look was made in this run, and none is stored.
  const { sm, w } = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [] });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  fs.rmSync(calls, { force: true });
  w.dev = 'd7';
  await sm.checkDisks();
  assert.ok(!docker().some((l) => / stop/.test(l)));
  assert.equal(sm.phase, 'ready');
});

test('the minute retry also covers another disk at the library\'s path: once the library disk is back, the engines start by themselves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm, w } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  w.uuid = 'VOL-A';
  await after(t, sm, 60_000);
  assert.equal(sm.phase, 'ready', sm.error ?? '');
});

test('the unreadable-id fallback of the main disk needs both the downloads folder and Movies', async (t) => {
  for (const folders of [[`${ROOT}/Movies`], [`${ROOT}/.downloads`]]) {
    t.mock.restoreAll();
    const { sm, made } = await make(t, { uuid: null, known: 'VOL-A', folders });
    await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/, folders.join());
    assert.deepEqual(made, []);
  }
});

test('the target of a library move is never taken for another library disk, nor from another source, nor in a move that failed', async (t) => {
  const a = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, extras: [XROOT], extraKnown: { [XROOT]: 'SSD' }, byMount: { [XMOUNT]: ['VOL-NEW'] }, move: { phase: 'done', source: XMOUNT, targetUuid: 'VOL-NEW' } });
  await assert.rejects(() => a.sm.applyAndWait(), /library_disk_changed: Fast SSD/);
  assert.deepEqual(a.extraKnown(), { [XROOT]: 'SSD' });
  t.mock.restoreAll();
  const b = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase: 'done', source: '/Volumes/Elsewhere', targetUuid: 'VOL-NEW' } });
  await assert.rejects(() => b.sm.applyAndWait(), /library_disk_changed/);
  t.mock.restoreAll();
  const c = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, move: { phase: 'error', source: MOUNT, targetUuid: 'VOL-NEW' } });
  await assert.rejects(() => c.sm.applyAndWait(), /library_disk_changed/);
  assert.equal(c.known(), 'VOL-OLD');
});

test('the card says the library\'s folders are on the other disk when they are, and leaves its sizes out when they could not be read', async (t) => {
  const { sm } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  assert.equal((await sm.status()).diskChanged?.holdsLibrary, true);
  sm.disksNow = async () => {
    throw new Error('df timed out');
  };
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  const d = (await sm.status()).diskChanged!;
  assert.equal(d.sizeBytes, null);
  assert.equal(d.usedBytes, null);
});

test('the minute check reads the phase and the holds again after asking the Mac: a start or a hold that began meanwhile is not stopped by it', async (t) => {
  const { sm, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS });
  await sm.applyAndWait();
  const ask = sm.diskInfo;
  for (const meanwhile of ['hold', 'start'] as const) {
    fs.rmSync(calls, { force: true });
    w.dev = `d-${meanwhile}`;
    w.uuid = 'VOL-B';
    sm.diskInfo = async (id) => {
      if (meanwhile === 'hold') (sm as unknown as { setHolds: (h: string[]) => void }).setHolds(['stop_everything']);
      else sm.running = new Promise(() => {});
      return ask(id);
    };
    await sm.checkDisks();
    assert.ok(!docker().some((l) => / stop/.test(l)), `stopped in the middle of a ${meanwhile}`);
    (sm as unknown as { setHolds: (h: string[]) => void }).setHolds([]);
    sm.running = null;
    sm.phase = 'ready';
  }
});

test('a disk removed from the library and another disk added later under the same name is not refused: its id is the one on file', async (t) => {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const { sm, extraKnown, settings, engines } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, extras: [XROOT], extraKnown: { [XROOT]: 'SSD-BEFORE' }, byMount: { [XMOUNT]: ['SSD-BEFORE'] } });
  await sm.applyAndWait();
  // Sonarr and Radarr hold nothing on it: it can be removed.
  sm.engines = () => ({ ...engines, radarr: { ...engines.radarr, get: async (p: string) => (p === '/movie' || p === '/rootfolder' ? [] : engines.radarr.get(p)) }, sonarr: { ...engines.sonarr, get: async (p: string) => (p === '/series' || p === '/rootfolder' ? [] : engines.sonarr.get(p)) } });
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const d = new LibraryDisks(settings as never, sm as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  await d.remove('x0');
  assert.deepEqual(extraKnown(), {}, 'the removed disk\'s id stayed on file');
  // Erased and given the same name: another volume id.
  const disk = { device: '/dev/disk7s1', mountPoint: XMOUNT, name: 'Fast SSD', sizeBytes: 4e12, usedBytes: 1e9, availableBytes: 4e12, external: true, libraryRoot: XROOT, fsType: 'apfs', readOnly: false };
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => (String(p) === '/Volumes' ? { dev: 1 } : String(p).startsWith('/Volumes/') ? { dev: 2 } : realStat(p, o as never))) as never);
  Object.assign(d as unknown as Record<string, unknown>, { listDisks: async () => [disk], volumeInfo: async () => ({ uuid: 'SSD-ERASED', name: 'Fast SSD' }) });
  sm.diskInfo = async (id) => ({ mountPoint: id, uuid: id === XMOUNT ? 'SSD-ERASED' : 'VOL-A', name: id.split('/')[2] });
  await d.add(XMOUNT);
  while (sm.running) await sm.running.catch(() => {});
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.deepEqual(extraKnown(), { [XROOT]: 'SSD-ERASED' });
});

test('a disk whose id the Mac does not say at the add is not added: nothing is noted, written or restarted (it cannot be told from a library disk)', async (t) => {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const { sm, extraKnown, settings } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, extraKnown: { [XROOT]: 'SSD-STALE' } });
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const d = new LibraryDisks(settings as never, sm as never, state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  const disk = { device: '/dev/disk7s1', mountPoint: XMOUNT, name: 'Fast SSD', sizeBytes: 4e12, usedBytes: 1e9, availableBytes: 4e12, external: true, libraryRoot: XROOT, fsType: 'apfs', readOnly: false };
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => (String(p) === '/Volumes' ? { dev: 1 } : String(p).startsWith('/Volumes/') ? { dev: 2 } : realStat(p, o as never))) as never);
  Object.assign(d as unknown as Record<string, unknown>, { listDisks: async () => [disk], volumeInfo: async () => ({ uuid: null, name: null }) });
  fs.rmSync(calls, { force: true });
  await assert.rejects(() => d.add(XMOUNT), /^Error: disk_unknown$/);
  assert.deepEqual(settings.get().libraryDisks, []);
  assert.deepEqual(extraKnown(), { [XROOT]: 'SSD-STALE' }, 'the ids on file changed');
  assert.deepEqual(docker(), [], 'the engines were restarted');
});

test('"This is the library disk now" is refused like its neighbours: during a library move, Stop everything, a disk disconnected on purpose, or any hold', async (t) => {
  const Fastify = (await import('fastify')).default;
  const { stackRoutes } = await import('../src/routes/stack.ts');
  const seen: string[] = [];
  const stack = { adoptDisk: async (root: string) => void seen.push(root) };
  for (const [key, value, code] of [
    ['migrate', { phase: 'switching' }, 'library_move_running'],
    ['quiet.all', { phase: 'stopped' }, 'stop_everything_on'],
    ['disks.disconnected', { slug: 'x0', name: 'Fast SSD', at: 1, stage: 'stopped' }, 'disk_disconnected'],
  ] as const) {
    const mem = new Map<string, unknown>([[key, value]]);
    const app = Fastify();
    await app.register(stackRoutes, { stack: stack as never, secrets: { get: () => ({}) } as never, settings: { get: () => ({}) } as never, state: { get: (k: string) => mem.get(k) ?? null } as never });
    const r = await app.inject({ method: 'POST', url: '/api/stack/adopt-disk', payload: { root: ROOT, uuid: 'VOL-B' } });
    assert.equal(r.statusCode, 409, key);
    assert.equal(r.json().error, code);
    await app.close();
  }
  assert.deepEqual(seen, [], 'the id on file could change during a move, Stop everything or a disconnect');
  // Any other hold: refused with `held`, also when it began while the Mac was asked; the id on file stays.
  const { sm, known } = await make(t, { uuid: 'VOL-B', known: 'VOL-A' });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  const setHolds = (h: string[]) => (sm as unknown as { setHolds: (h: string[]) => void }).setHolds(h);
  setHolds(['library_switch']);
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-B'), /^Error: held$/);
  setHolds([]);
  const ask = sm.diskInfo;
  sm.diskInfo = async (id) => (setHolds(['stop_everything']), ask(id));
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-B'), /^Error: held$/);
  assert.equal(known(), 'VOL-A');
  setHolds([]);
});

// ---------- Third pass: the last good look decides when the Mac does not answer ----------

const LOOKS = 'stack.diskLooks';
const looks = (store: Map<string, unknown> | null) => (store?.get(LOOKS) ?? null) as Record<string, { dev: string; uuid: string; at: number }> | null;

test('a re-start of the engines while they run, with the old disk\'s copy mounted and the Mac silent once, stops nothing', async (t) => {
  const { sm, w } = await make(t, { uuid: 'VOL-NEW', known: 'VOL-NEW', folders: LIB_FOLDERS, copies: [OLD_COPY], move: { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' } });
  await sm.applyAndWait();
  // A settings save, the VPN watchdog or "Restart & reconfigure engines" starts them again; the Mac's tool times out.
  fs.rmSync(calls, { force: true });
  w.uuid = null;
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.ok(!docker().some((l) => / stop/.test(l)), 'the running engines were stopped on the right disk');
});

test('after a restart of Core, the same device with the Mac silent starts with no wait, and the Mac is asked again the next minute', async (t) => {
  const store = new Map<string, unknown>();
  const first = await make(t, { uuid: 'VOL-NEW', known: 'VOL-NEW', folders: LIB_FOLDERS, copies: [OLD_COPY], store });
  await first.sm.applyAndWait();
  t.mock.restoreAll();
  // A new manager over the same stores (Core restarted after a self-update); the disk stayed mounted.
  const { sm, asked, w } = await make(t, { uuid: null, known: 'VOL-NEW', folders: LIB_FOLDERS, copies: [OLD_COPY], store });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.ok(!docker().some((l) => / stop/.test(l)));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const before = asked.length;
  now += 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 1, 'not asked again the next minute');
  assert.equal(sm.phase, 'ready');
  // Once it answers, it is left alone for half an hour.
  w.uuid = 'VOL-NEW';
  now += 60_000;
  await sm.checkDisks();
  now += 60_000;
  await sm.checkDisks();
  assert.equal(asked.length, before + 2);
});

test('the old disk at the library\'s path, with the library disk away and the Mac silent, is not taken on its folders, and is tried every minute', async (t) => {
  const store = new Map<string, unknown>();
  const before = await make(t, { uuid: 'VOL-NEW', known: 'VOL-NEW', folders: LIB_FOLDERS, store, dev: 'the-new-disk' });
  await before.sm.applyAndWait();
  t.mock.restoreAll();
  // The new disk is unplugged; the old one (its name not changed) came up at the library's path. No other copy is
  // mounted: the copy is the disk at the path.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm, made, asked, w } = await make(t, { uuid: null, known: 'VOL-NEW', folders: LIB_FOLDERS, store, dev: 'the-old-disk', copies: [] });
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(made, [], 'a folder made on a disk that cannot be told');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started on a guess');
  const n = asked.length;
  await after(t, sm, 60_000);
  assert.ok(asked.length > n, 'not asked again a minute later');
  assert.match(sm.error ?? '', /^library_disk_unknown: Library$/);
  // The first look that reads the id decides.
  w.uuid = 'VOL-OLD';
  await after(t, sm, 60_000);
  assert.match(sm.error ?? '', /^library_disk_changed: Library$/);
  assert.ok(!docker().some((l) => / up /.test(l)));
});

test('a running install whose device changed while the Mac is silent is stopped even with no copy mounted, and starts again by itself once the id is the library disk\'s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, copies: [] });
  await sm.applyAndWait();
  fs.rmSync(calls, { force: true });
  w.uuid = null;
  w.dev = 'd7';
  await sm.checkDisks();
  assert.ok(docker().some((l) => / stop/.test(l)), 'the engines kept running on a guess');
  while (sm.running) await sm.running.catch(() => {});
  assert.match(sm.error ?? '', /^library_disk_unknown: Library$/);
  w.uuid = 'VOL-A';
  await after(t, sm, 60_000);
  assert.equal(sm.phase, 'ready', sm.error ?? '');
});

test('with no look kept (the first start of this version), a silent Mac is ruled as before: the folders and no copy start, a copy mounted waits', async (t) => {
  const plain = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [] });
  await plain.sm.applyAndWait();
  assert.equal(plain.sm.phase, 'ready');
  t.mock.restoreAll();
  const copy = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  await assert.rejects(() => copy.sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(copy.made, []);
});

test('a look is kept only after the Mac said the id and it was the library disk\'s', async (t) => {
  const store = new Map<string, unknown>();
  // Taken on its folders with the Mac silent: nothing kept.
  const silent = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, store });
  await silent.sm.applyAndWait();
  assert.equal(looks(store), null, 'a look kept with no id read');
  t.mock.restoreAll();
  // Another disk at the path: nothing kept.
  const other = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS, store });
  await assert.rejects(() => other.sm.applyAndWait(), /library_disk_changed/);
  assert.equal(looks(store), null, 'a look kept of another disk');
  t.mock.restoreAll();
  // The library disk, its id read: kept, with its device.
  const right = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'd9' });
  await right.sm.applyAndWait();
  const kept = looks(store)?.[ROOT];
  assert.equal(kept?.dev, 'd9');
  assert.equal(kept?.uuid, 'VOL-A');
  assert.equal(typeof kept?.at, 'number');
});

test('a kept look whose id is not the one on file is not used', async (t) => {
  const store = new Map<string, unknown>([[LOOKS, { [ROOT]: { dev: 'd1', uuid: 'VOL-OLD', at: Date.now() } }]]);
  const { sm, made } = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY], store, dev: 'd1' });
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(made, []);
});

test('a day of unchanged looks writes the kept look at most once', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { sm, writes } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS });
  await sm.applyAndWait();
  assert.equal(writes.length, 1);
  // A re-start the same hour: nothing new to keep.
  await sm.applyAndWait();
  for (let m = 0; m < 24 * 60 - 1; m++) {
    now += 60_000;
    await sm.checkDisks();
  }
  assert.equal(writes.length, 1, 'written more than once in a day');
  for (let m = 0; m < 31; m++) {
    now += 60_000;
    await sm.checkDisks();
  }
  assert.equal(writes.length, 2, 'a look over a day old is written again');
});

test('the install that works today, upgraded from the released version with no look kept, starts with no refusal, and its second start has a kept look', async (t) => {
  const store = new Map<string, unknown>();
  const move = { phase: 'done', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' };
  const first = await make(t, { uuid: 'VOL-NEW', known: 'VOL-NEW', folders: LIB_FOLDERS, move, store });
  await first.sm.applyAndWait();
  assert.equal(first.sm.phase, 'ready');
  assert.ok(!first.logs.some((l) => /not the library disk|another disk/i.test(l)), first.logs.join('\n'));
  assert.equal(looks(store)?.[ROOT]?.uuid, 'VOL-NEW');
  t.mock.restoreAll();
  // The next update: the old disk's copy mounted meanwhile (Connect), and the Mac's tool times out at that start.
  const second = await make(t, { uuid: null, known: 'VOL-NEW', folders: LIB_FOLDERS, move, store, copies: [OLD_COPY] });
  await second.sm.applyAndWait();
  assert.equal(second.sm.phase, 'ready', second.sm.error ?? '');
});

test('the owner\'s choice and a library move\'s handover keep a look with the new id', async (t) => {
  const store = new Map<string, unknown>();
  const { sm } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS, store });
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  // The Mac says the id at the tap, and not at the start that follows it.
  sm.diskInfo = (() => {
    const a: (string | null)[] = ['VOL-B', null];
    return async (id: string) => ({ mountPoint: id, uuid: a.length > 1 ? a.shift()! : a[0], name: 'Library' });
  })();
  await sm.adoptDisk(ROOT, 'VOL-B');
  assert.equal(looks(store)?.[ROOT]?.uuid, 'VOL-B');
  while (sm.running) await sm.running.catch(() => {});
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  t.mock.restoreAll();
  const store2 = new Map<string, unknown>();
  const h = await make(t, { uuid: 'VOL-NEW', known: 'VOL-OLD', folders: LIB_FOLDERS, store: store2, move: { phase: 'switching', source: MOUNT, sourceUuid: 'VOL-OLD', targetUuid: 'VOL-NEW' } });
  await h.sm.applyAndWait();
  assert.equal(looks(store2)?.[ROOT]?.uuid, 'VOL-NEW');
});

test('a look that cannot be kept is said once in the log and changes nothing else', async (t) => {
  const { sm, logs } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, storeFails: true });
  await sm.applyAndWait();
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.equal(logs.filter((l) => /^Could not keep the last good look at the library disk/.test(l)).length, 1, logs.join('\n'));
});

test('what tells the volume at a library path apart stays the same across a restart of Core, differs for another disk with a copy, and says nothing without the library folder', async (t) => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const real = () => (new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM).devOf;
  // Two disks, each with its top folder and a library folder; the second holds a copy with the same times.
  const diskA = path.join(tmp, 'disk-a');
  const diskB = path.join(tmp, 'disk-b');
  fs.mkdirSync(path.join(diskA, 'CineHarbor'), { recursive: true });
  fs.mkdirSync(path.join(diskB, 'CineHarbor'), { recursive: true });
  const st = fs.statSync(path.join(diskA, 'CineHarbor'));
  fs.utimesSync(path.join(diskB, 'CineHarbor'), st.atime, st.mtime);
  const diskC = path.join(tmp, 'disk-c');
  fs.mkdirSync(diskC, { recursive: true });
  // Whichever disk is mounted at /Volumes/Library now.
  let at = diskA;
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => realStat(String(p).startsWith(MOUNT) ? at + String(p).slice(MOUNT.length) : p, o as never)) as never);
  const first = real()(ROOT);
  assert.equal(real()(ROOT), first, 'a restart of Core changed what was seen');
  at = diskB;
  assert.notEqual(real()(ROOT), first, 'another disk with a copy at the same path looks like the library disk');
  at = diskC;
  assert.throws(() => real()(ROOT), 'no library folder, and still something said');
});

test('the time a library disk cannot be told is counted only while it is the reason: a disk away in between starts the count again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm } = await make(t, { uuid: null, known: 'VOL-NEW', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_unknown/);
  const since = () => (sm as unknown as { unknownSince: number | null }).unknownSince;
  const first = since();
  assert.equal(typeof first, 'number');
  // The disk is away for two hours.
  sm.mounted = () => false;
  now += 120 * 60_000;
  await after(t, sm, 60_000);
  assert.match(sm.error ?? '', /^library_disk_missing/);
  assert.equal(since(), null, 'still counting while the disk was away');
  sm.mounted = () => true;
  now += 60_000;
  await after(t, sm, 60_000);
  assert.match(sm.error ?? '', /^library_disk_unknown/);
  assert.equal(since(), now, 'counted from the first time');
});

test('the Library disks list writes no hard-link test file on a disk the engines\' start cannot tell, nor on another disk at the library\'s path', async (t) => {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  for (const [world, code] of [
    [{ uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY] }, /library_disk_unknown/],
    [{ uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS }, /library_disk_changed/],
    [{ uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS }, null],
  ] as const) {
    t.mock.restoreAll();
    const { sm, settings } = await make(t, { ...world, copies: [...(('copies' in world && world.copies) || [])] });
    if (code) await assert.rejects(() => sm.applyAndWait(), code);
    else await sm.applyAndWait();
    const mem = new Map<string, unknown>();
    const d = new LibraryDisks(settings as never, sm as never, { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) } as never, () => {}, { ensure: async () => {}, scan: async () => {} });
    const probed: string[] = [];
    Object.assign(d as unknown as Record<string, unknown>, { listDisks: async () => [{ device: '/dev/disk9s1', mountPoint: MOUNT, name: 'Library', sizeBytes: 1, usedBytes: 1, availableBytes: 1, external: true, fsType: 'hfs', readOnly: false }], hardlinks: (r: string) => (probed.push(r), true), items: async () => [] });
    const t0 = fs.statSync;
    // The disk is mounted (another device than the folder /Volumes itself).
    t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => (String(p) === '/Volumes' ? { dev: 1 } : String(p).startsWith('/Volumes/') ? { dev: 2 } : t0(p, o as never))) as never);
    await d.list();
    if (code) assert.deepEqual(probed, [], `a test file written on a disk the start refuses (${code})`);
    else assert.deepEqual(probed, [ROOT], 'the library disk itself is probed as before');
  }
});

test('the copies of a library looked for on the mounted disks never count the library\'s own folder, nor a running copy\'s target', async (t) => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const NEW1 = '/Volumes/Library 1/CineHarbor';
  const TARGET = '/Volumes/Library 2/CineHarbor';
  const { settings } = await make(t, { uuid: null, known: 'VOL-NEW', folders: [...LIB_FOLDERS, `${OLD_COPY}/.downloads`, `${OLD_COPY}/Movies`, `${NEW1}/.downloads`, `${NEW1}/Movies`, `${TARGET}/.downloads`, `${TARGET}/Movies`] });
  const prev = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', ((p: string, o?: unknown) => (String(p) === '/Volumes' ? ['Library', 'Library old', 'Library 1', 'Library 2', 'Macintosh HD'] : (prev as (p: string, o?: unknown) => unknown)(p, o))) as never);
  for (const root of [ROOT, `${ROOT}/`]) {
    settings.update({ libraryRoot: root } as never);
    const sm = new StackManager(settings as never, { get: () => ({}) } as never) as unknown as SM & { notTheLibrary: () => string[] };
    // The target of a library copy that runs now is the library's next disk, not a copy of it.
    sm.notTheLibrary = () => ['/Volumes/Library 2'];
    assert.deepEqual(sm.copiesMounted().sort(), [NEW1, OLD_COPY].sort(), root);
  }
});

// ---------- Fourth pass: a look of one moment, a look that could not be written, what tells a volume apart ----------

test('a look is of one moment: a disk that takes the path while the Mac answers is not kept with the other disk\'s device, and a later silent start with the other disk at the path is not taken', async (t) => {
  const store = new Map<string, unknown>();
  const first = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devA' });
  await first.sm.applyAndWait();
  t.mock.restoreAll();
  // Core restarted. The old disk B is at the path when its device is read; while the Mac is asked, the library disk A
  // takes the path again, and the Mac says A's id.
  const swap = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devB' });
  const ask = swap.sm.diskInfo;
  swap.sm.diskInfo = async (id) => ((swap.w.dev = 'devA'), ask(id));
  // The start does not go on with a look whose disk changed while the Mac answered: it waits for the next minute.
  await assert.rejects(() => swap.sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(swap.made, [], 'a folder made on a disk that changed during the look');
  for (const [root, l] of Object.entries(looks(store) ?? {})) assert.ok(!(l.dev === 'devB' && l.uuid === 'VOL-A'), `${root}: B's device kept with A's id`);
  // The owner's "this is the library disk now" too: the disk the Mac named is the one whose device is kept.
  swap.sm.diskInfo = async (id) => ((swap.w.dev = 'devC'), { mountPoint: id, uuid: 'VOL-A', name: 'Library' });
  swap.w.dev = 'devB';
  await swap.sm.adoptDisk(ROOT, 'VOL-A');
  // The disk at the path changed while the Mac was asked: nothing new is kept by the choice, the look of before stands
  // (the start the choice begins makes its own look, of one moment, later).
  assert.equal(looks(store)?.[ROOT]?.dev, 'devA', 'a device read before or after the Mac\'s answer kept at the owner\'s choice');
  while (swap.sm.running) await swap.sm.running.catch(() => {});
  t.mock.restoreAll();
  // Later: A away, B at the path, the Mac silent. B is not taken on its folders.
  const later = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devB', copies: [] });
  await assert.rejects(() => later.sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(later.made, [], 'a folder made on the other disk');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started on the other disk');
});

test('a look that could not be written is not ruled by: the right disk on a new device, a store that refuses writes, a right read, then a re-start with the Mac silent stops nothing', async (t) => {
  // An older look in the store (the disk came back on another device node since), and a store that refuses writes.
  const store = new Map<string, unknown>([[LOOKS, { [ROOT]: { dev: 'd-old-node', uuid: 'VOL-A', at: Date.now() } }]]);
  const { sm, w, logs } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, storeFails: true, dev: 'd-new-node', copies: [] });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  const said = logs.filter((l) => /^Could not keep the last good look at the library disk/.test(l));
  assert.equal(said.length, 1);
  assert.ok(!/as if none was kept/.test(said[0]), `the log says what is not true: ${said[0]}`);
  // A re-start (a settings save) and the minute checks with the Mac silent: the look this run made decides.
  fs.rmSync(calls, { force: true });
  w.uuid = null;
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 40; i++) {
    now += 60_000;
    await sm.checkDisks();
  }
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.ok(!docker().some((l) => / stop/.test(l)), 'the engines were stopped on the right disk');
  // Another disk at the path is still not taken by it.
  w.dev = 'd-other';
  now += 60_000;
  await sm.checkDisks();
  while (sm.running) await sm.running.catch(() => {});
  assert.match(sm.error ?? '', /^library_disk_unknown: Library$/);
});

test('what tells a volume apart is the mount\'s device number with the library folder\'s own number and birth time: each alone makes another volume, and the top folder\'s time, which the owner\'s disks may not keep, changes nothing', async (t) => {
  const { StackManager } = await import('../src/stack/manager.ts');
  const devOf = (new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM).devOf;
  let mount = { dev: 16777234, birthtimeMs: 1_600_000_000_000 };
  let folder = { ino: 4021, birthtimeMs: 1_700_000_000_123 };
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => (String(p) === MOUNT ? mount : String(p) === ROOT ? folder : realStat(p, o as never))) as never);
  const first = devOf(ROOT);
  mount = { ...mount, birthtimeMs: 1_650_000_000_000 };
  assert.equal(devOf(ROOT), first, 'the top folder\'s time changed what tells the volume apart');
  for (const [what, change] of [
    ['the device number', () => (mount = { ...mount, dev: 16777235 })],
    ['the library folder\'s number', () => (folder = { ...folder, ino: 4022 })],
    ['the library folder\'s birth time', () => (folder = { ...folder, birthtimeMs: 1_700_000_000_124 })],
  ] as const) {
    const before = devOf(ROOT);
    change();
    assert.notEqual(devOf(ROOT), before, `${what} alone did not make another volume`);
  }
});

test('the library\'s folders come before the kept look: the same device with the Mac silent and the folders missing is another disk, and nothing is made on it', async (t) => {
  const store = new Map<string, unknown>([[LOOKS, { [ROOT]: { dev: 'd1', uuid: 'VOL-A', at: Date.now() } }]]);
  const { sm, made } = await make(t, { uuid: null, known: 'VOL-A', folders: [], store, dev: 'd1', copies: [] });
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.deepEqual(made, [], 'a folder made on a disk that cannot be told');
});

test('the report shows, for each library disk, what tells it apart now, the kept look, and how many times a look was kept since Core started', async (t) => {
  const { sm, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: 'd1' });
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', ((p: string, o?: unknown) => (String(p) === MOUNT ? { dev: 7 } : String(p) === ROOT ? { ino: 42, birthtimeMs: 1_700_000_000_000 } : realStat(p, o as never))) as never);
  assert.deepEqual(sm.lookReport().map((r) => [r.root, r.kept, r.keptTimes]), [[ROOT, null, 0]]);
  await sm.applyAndWait();
  w.dev = 'd2';
  await sm.checkDisks();
  const [r] = sm.lookReport();
  assert.deepEqual(r.now, { dev: 7, ino: 42, birthtimeMs: 1_700_000_000_000 });
  assert.equal(r.kept?.dev, 'd2');
  assert.equal(r.kept?.uuid, 'VOL-A');
  assert.equal(r.keptTimes, 2);
});

test('a library disk whose look keeps changing though its id stays the same is said by the stack, so State now can mark it', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  // What tells the volume apart is "<device number>/<folder number>:<folder birth time>" (devOf).
  const { sm, w } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: '7/100:5' });
  await sm.applyAndWait();
  // The library folder's number changes at every minute under the same device number, while the Mac says the same id.
  for (let i = 1; i <= 3; i++) {
    now += 60_000;
    w.dev = `7/${100 + i}:5`;
    await sm.checkDisks();
  }
  assert.deepEqual((await sm.status()).diskLookChurn, [], 'three changes in an hour are not marked');
  now += 60_000;
  w.dev = '7/104:5';
  await sm.checkDisks();
  assert.deepEqual((await sm.status()).diskLookChurn, [{ name: 'Library', times: 4 }]);
  // An hour later with nothing new: no longer said.
  now += 61 * 60_000;
  assert.deepEqual((await sm.status()).diskLookChurn, []);
});

test('only a change of the library folder under the same device number counts toward the mark: a disk that drops off and comes back, looks that changed nothing, and two disks made the library disk on purpose do not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Three drops and returns in an hour: another device number each time (the cable), the same disk.
  const cable = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: '7/100:5' });
  await cable.sm.applyAndWait();
  let there = true;
  cable.sm.mounted = () => there;
  for (const dev of ['8/100:5', '9/100:5', '10/100:5']) {
    there = false;
    await cable.sm.checkDisks();
    while (cable.sm.running) await cable.sm.running.catch(() => {});
    there = true;
    cable.w.dev = dev;
    await after(t, cable.sm, 60_000);
    assert.equal(cable.sm.phase, 'ready', cable.sm.error ?? '');
  }
  assert.deepEqual((await cable.sm.status()).diskLookChurn, [], 'a disk that dropped off three times is marked as changing identity');
  t.mock.restoreAll();
  t.mock.timers.reset();
  // Four starts and the half-hour looks with nothing changed: nothing counted.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calm = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: '7/100:5' });
  for (let i = 0; i < 4; i++) {
    await calm.sm.applyAndWait();
    now += 31 * 60_000;
    await calm.sm.checkDisks();
  }
  assert.deepEqual((await calm.sm.status()).diskLookChurn, []);
  assert.equal(calm.sm.lookReport()[0].keptTimes, 1, 'looks that changed nothing were counted');
  t.mock.restoreAll();
  // Two ids with two changes each in an hour (the owner made another disk the library disk): not one disk's identity.
  now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const two = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: '7/100:5' });
  await two.sm.applyAndWait();
  for (const dev of ['7/101:5', '7/102:5']) {
    now += 60_000;
    two.w.dev = dev;
    await two.sm.checkDisks();
  }
  now += 60_000;
  two.w.uuid = 'VOL-B';
  two.w.dev = '7/103:5';
  await two.sm.adoptDisk(ROOT, 'VOL-B');
  while (two.sm.running) await two.sm.running.catch(() => {});
  for (const dev of ['7/104:5', '7/105:5']) {
    now += 60_000;
    two.w.dev = dev;
    await two.sm.checkDisks();
  }
  assert.equal(two.sm.phase, 'ready', two.sm.error ?? '');
  assert.deepEqual((await two.sm.status()).diskLookChurn, [], 'two disks made the library disk on purpose are marked as one changing identity');
});

test('the start that cannot tell the disk says whether a copy of the library is mounted too, for State now', async (t) => {
  const store = new Map<string, unknown>([[LOOKS, { [ROOT]: { dev: 'd-before', uuid: 'VOL-A', at: Date.now() } }]]);
  const moved = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'd-now', copies: [] });
  await assert.rejects(() => moved.sm.applyAndWait(), /library_disk_unknown/);
  assert.equal((await moved.sm.status()).diskUnknownCopy, false, 'a copy said to be mounted when none is');
  t.mock.restoreAll();
  const copy = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, copies: [OLD_COPY] });
  await assert.rejects(() => copy.sm.applyAndWait(), /library_disk_unknown/);
  assert.equal((await copy.sm.status()).diskUnknownCopy, true);
});

// ---------- Fifth pass: the library disk connected under another name; a swap seen during the Mac's answer ----------

const AWAY = '/Volumes/Library 1';
/** The Mac's disks: the library disk at "Library 1", and (when `place`) another disk in its usual place. */
const disksWith = (place: boolean) => async () => [
  ...(place ? [{ device: '/dev/disk8s1', mountPoint: MOUNT, name: 'Library', sizeBytes: 4e12, usedBytes: 1e12, availableBytes: 3e12, external: true, libraryRoot: ROOT, fsType: 'exfat', readOnly: false }] : []),
  { device: '/dev/disk9s1', mountPoint: AWAY, name: 'Library 1', sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${AWAY}/CineHarbor`, fsType: 'exfat', readOnly: false },
];
const AWAY_FOLDERS = [`${AWAY}/CineHarbor/.downloads`, `${AWAY}/CineHarbor/Movies`];
type Elsewhere = { root: string; mount: string; other: string | null; renamesBack: boolean } | null;
const elsewhereOf = async (sm: SM) => ((await sm.status()) as unknown as { diskElsewhere: Elsewhere }).diskElsewhere;

test('while another disk holds the library disk\'s place, the start says where the library disk is connected and which disk holds its place', async (t) => {
  // Another disk at the library's path (the Mac says its id), the library disk at "Library 1".
  const { sm, made } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  // (Sixth pass, G5: whether the rename-back takes it once its place is free is said in this case too.)
  assert.deepEqual(await elsewhereOf(sm), { root: ROOT, mount: 'Library 1', other: 'Library', renamesBack: true });
  assert.deepEqual(made, []);
  // The disk in its place cannot be told (the Mac silent about it, a copy of the library mounted): said the same way.
  t.mock.restoreAll();
  const silent = await make(t, { uuid: null, known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [MOUNT]: [null], [AWAY]: ['VOL-A'] }, copies: [`${AWAY}/CineHarbor`] });
  silent.sm.disksNow = disksWith(true);
  await assert.rejects(() => silent.sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(await elsewhereOf(silent.sm), { root: ROOT, mount: 'Library 1', other: 'Library', renamesBack: true });
});

test('while only a leftover folder holds the library disk\'s place, the start says where it is connected and that CineHarbor gives it its name back', async (t) => {
  const { sm } = await make(t, { uuid: null, known: 'VOL-A', folders: AWAY_FOLDERS, byMount: { [AWAY]: ['VOL-A'] } });
  sm.mounted = (p) => !p.startsWith(MOUNT + '/') && p !== MOUNT;
  sm.disksNow = disksWith(false);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_missing: Library$/);
  assert.deepEqual(await elsewhereOf(sm), { root: ROOT, mount: 'Library 1', other: null, renamesBack: true });
  // Two disks that look like it (the rename-back would not choose): the owner is not told it happens by itself.
  t.mock.restoreAll();
  const two = await make(t, { uuid: null, known: 'VOL-A', folders: [...AWAY_FOLDERS, '/Volumes/Library 2/CineHarbor/.downloads', '/Volumes/Library 2/CineHarbor/Movies'], byMount: { [AWAY]: ['VOL-A'], ['/Volumes/Library 2']: ['VOL-OLD'] } });
  two.sm.mounted = (p) => !p.startsWith(MOUNT + '/') && p !== MOUNT;
  two.sm.disksNow = async () => [...(await disksWith(false)()), { ...(await disksWith(false)())[0], device: '/dev/disk7s1', mountPoint: '/Volumes/Library 2', name: 'Library 2' }];
  await assert.rejects(() => two.sm.applyAndWait(), /^Error: library_disk_missing: Library$/);
  assert.deepEqual(await elsewhereOf(two.sm), { root: ROOT, mount: 'Library 1', other: null, renamesBack: false });
});

test('with the Mac silent about the ids, nothing is said about the library disk being connected elsewhere: it is not known', async (t) => {
  const { sm } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: [null] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await elsewhereOf(sm), null);
  t.mock.restoreAll();
  const away = await make(t, { uuid: null, known: 'VOL-A', folders: AWAY_FOLDERS });
  away.sm.mounted = (p) => !p.startsWith(MOUNT + '/') && p !== MOUNT;
  away.sm.disksNow = disksWith(false);
  await assert.rejects(() => away.sm.applyAndWait(), /^Error: library_disk_missing: Library$/);
  assert.equal(await elsewhereOf(away.sm), null);
});

test('"This is the library disk now" is refused while the library disk itself is connected under another name, and nothing is noted', async (t) => {
  const { sm, known, made } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-B'), /^Error: library_disk_elsewhere$/);
  assert.equal(known(), 'VOL-A', 'the id on file was replaced by the other disk\'s');
  assert.equal(Boolean(sm.running), false, 'a start was begun');
  assert.deepEqual(made, []);
  // Once the library disk is gone from "Library 1" (ejected), the owner's choice works as before.
  sm.disksNow = async () => (await disksWith(true)()).filter((d) => d.mountPoint !== AWAY);
  await sm.adoptDisk(ROOT, 'VOL-B');
  assert.equal(known(), 'VOL-B');
  while (sm.running) await sm.running.catch(() => {});
});

test('a disk that takes the library\'s path while the Mac answers is not gone on with: nothing is made, the start waits, and the next minute decides by what the Mac says then', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Map<string, unknown>();
  // The library disk A at the path when its device is read and when the Mac answers; another disk B there at the
  // second read, right after the answer.
  const { sm, w, made, logs } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devA' });
  const ask = sm.diskInfo;
  sm.diskInfo = async (id) => {
    const r = await ask(id);
    w.dev = 'devB';
    return r;
  };
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(made, [], 'a folder made on the disk that took the path');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started');
  assert.equal(looks(store), null, 'a look was kept');
  assert.equal(logs.filter((l) => /changed while the Mac was asked/.test(l)).length, 1);
  // The next minute: B is there, and the Mac says B's id: another disk.
  sm.diskInfo = ask;
  w.uuid = 'VOL-B';
  await after(t, sm, 60_000);
  assert.match(sm.error ?? '', /^library_disk_changed: Library$/);
  assert.deepEqual(made, []);
  // A is back, and the Mac says A's id: the engines start.
  w.dev = 'devA';
  w.uuid = 'VOL-A';
  await after(t, sm, 60_000);
  assert.equal(sm.phase, 'ready', sm.error ?? '');
});

// ---------- Sixth pass (FIXES-DISKS-6.md): ids whatever their case, no adoption while another disk may be the
// library disk, no first sighting while a copy is mounted, and what brings the library disk back ----------

type Maybe = { root: string; mount: string } | null;
const maybeOf = async (sm: SM) => ((await sm.status()) as unknown as { diskMaybeElsewhere: Maybe }).diskMaybeElsewhere;

test('a volume id on file in small letters is the library disk the Mac names in capitals: at the start, in the look elsewhere and in the owner\'s choice', async (t) => {
  const { sm, known } = await make(t, { uuid: 'VOL-A', known: 'vol-a', folders: LIB_FOLDERS });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready', sm.error ?? '');
  assert.equal(known(), 'vol-a', 'the id on file was rewritten');
  // The library disk at "Library 1", another disk in its place: it is found there by its id.
  t.mock.restoreAll();
  const away = await make(t, { uuid: 'VOL-B', known: 'vol-a', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] } });
  away.sm.disksNow = disksWith(true);
  await assert.rejects(() => away.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal((await elsewhereOf(away.sm))?.mount, 'Library 1');
  // The owner's choice sends back the id the screen showed, whatever its case.
  t.mock.restoreAll();
  const adopt = await make(t, { uuid: 'VOL-NEW', known: 'VOL-A', folders: [] });
  adopt.sm.disksNow = async () => [{ device: '/dev/disk8s1', mountPoint: MOUNT, name: 'Library', sizeBytes: 4e12, usedBytes: 0, availableBytes: 4e12, external: true, libraryRoot: ROOT, fsType: 'apfs', readOnly: false }];
  await assert.rejects(() => adopt.sm.applyAndWait(), /library_disk_changed/);
  await adopt.sm.adoptDisk(ROOT, 'vol-new');
  // Noted as the Mac says it.
  assert.equal(adopt.known(), 'VOL-NEW');
  while (adopt.sm.running) await adopt.sm.running.catch(() => {});
  assert.equal(adopt.sm.phase, 'ready', adopt.sm.error ?? '');
});

test('while a disk named like the library disk with a number after it holds a library\'s folders and the Mac has not said its id, no other disk is taken as the library disk: nothing offered, the request refused, nothing noted, and the next minute decides', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The old disk (a full copy) at the library's path, the library disk at "Library 1"; the Mac silent about that one.
  const { sm, known, made, w } = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: [null] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await elsewhereOf(sm), null);
  assert.deepEqual(await maybeOf(sm), { root: ROOT, mount: 'Library 1' });
  fs.rmSync(calls, { force: true });
  // A page from before, or a request by hand.
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_maybe_elsewhere: Library 1$/);
  assert.equal(known(), 'VOL-A', 'the other disk was noted as the library disk');
  assert.equal(Boolean(sm.running), false, 'a start was begun');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started on the other disk');
  assert.deepEqual(made, []);
  // A minute later the Mac answers that it is the library disk: the earlier rules decide (where it is, no adoption).
  w.byMount[AWAY] = ['VOL-A'];
  await after(t, sm, 60_000);
  assert.equal((await elsewhereOf(sm))?.mount, 'Library 1');
  assert.equal(await maybeOf(sm), null);
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_elsewhere$/);
  // Or that it is another disk: the owner's choice is his again.
  w.byMount[AWAY] = ['VOL-OTHER'];
  await after(t, sm, 60_000);
  assert.equal(await elsewhereOf(sm), null);
  assert.equal(await maybeOf(sm), null);
  await sm.adoptDisk(ROOT, 'VOL-OLD');
  assert.equal(known(), 'VOL-OLD');
  while (sm.running) await sm.running.catch(() => {});
});

test('with no id on file, a start while a copy of the library is mounted on another disk notes nothing, makes nothing and starts nothing, and waits for the owner to say which disk is the library\'s', async (t) => {
  const { STACK_DIR } = await import('../src/stack/layout.ts');
  const file = path.join(STACK_DIR, 'library-disk.json');
  for (const [world, content] of [
    ['the id file missing', null],
    ['the id file unreadable', '{not json'],
    ['the id filed under another root', JSON.stringify({ root: `${ROOT}/`, uuid: 'VOL-A' })],
  ] as const) {
    for (const said of ['VOL-OLD', null]) {
      t.mock.restoreAll();
      const { sm, made } = await make(t, { uuid: said, known: null, folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] }, copies: [`${AWAY}/CineHarbor`] });
      if (content) fs.writeFileSync(file, content);
      sm.disksNow = disksWith(true);
      await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/, `${world}, the Mac ${said ? 'answering' : 'silent'}`);
      assert.deepEqual(made, [], `${world}: a folder made`);
      assert.ok(!docker().some((l) => / up /.test(l)), `${world}: the engines were started`);
      assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, content, `${world}: an id was noted`);
      const st = (await sm.status()) as unknown as { diskChanged: { uuid: string | null; holdsLibrary: boolean } | null; diskUnnoted: boolean };
      assert.equal(st.diskUnnoted, true, world);
      assert.equal(st.diskChanged?.uuid, said, `${world}: the card is not told what is there`);
      assert.equal(st.diskChanged?.holdsLibrary, true);
    }
  }
  // The owner says the disk at the path is the library's (the ids of both read): noted, and the engines start.
  t.mock.restoreAll();
  const owner = await make(t, { uuid: 'VOL-OLD', known: null, folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] }, copies: [`${AWAY}/CineHarbor`] });
  owner.sm.disksNow = disksWith(true);
  await assert.rejects(() => owner.sm.applyAndWait(), /library_disk_unknown/);
  await owner.sm.adoptDisk(ROOT, 'VOL-OLD');
  assert.equal(owner.known(), 'VOL-OLD');
  while (owner.sm.running) await owner.sm.running.catch(() => {});
  assert.equal(owner.sm.phase, 'ready', owner.sm.error ?? '');
  // The other one's id not read: not even the owner's word is taken (it may be the library disk).
  t.mock.restoreAll();
  const silent = await make(t, { uuid: 'VOL-OLD', known: null, folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: [null] }, copies: [`${AWAY}/CineHarbor`] });
  silent.sm.disksNow = disksWith(true);
  await assert.rejects(() => silent.sm.applyAndWait(), /library_disk_unknown/);
  await assert.rejects(() => silent.sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_maybe_elsewhere: Library 1$/);
  assert.equal(silent.known(), null);
  // No copy mounted anywhere: as before, the disk at the path is noted and the engines start.
  t.mock.restoreAll();
  const alone = await make(t, { uuid: 'VOL-A', known: null, folders: LIB_FOLDERS });
  await alone.sm.applyAndWait();
  assert.equal(alone.sm.phase, 'ready');
  assert.equal(alone.known(), 'VOL-A');
  assert.equal(((await alone.sm.status()) as unknown as { diskUnnoted: boolean }).diskUnnoted, false);
});

test('while another disk holds the library disk\'s place, the start says whether the rename-back would take the library disk once that place is free', async (t) => {
  const { sm } = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  assert.deepEqual(await elsewhereOf(sm), { root: ROOT, mount: 'Library 1', other: 'Library', renamesBack: true });
  // Two disks that look like it: the rename-back would choose neither.
  t.mock.restoreAll();
  const L2 = '/Volumes/Library 2';
  const two = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS, `${L2}/CineHarbor/.downloads`, `${L2}/CineHarbor/Movies`], byMount: { [AWAY]: ['VOL-A'], [L2]: ['VOL-OLD'] } });
  two.sm.disksNow = async () => [...(await disksWith(true)()), { ...(await disksWith(false)())[0], device: '/dev/disk7s1', mountPoint: L2, name: 'Library 2' }];
  await assert.rejects(() => two.sm.applyAndWait(), /library_disk_changed/);
  assert.deepEqual(await elsewhereOf(two.sm), { root: ROOT, mount: 'Library 1', other: 'Library', renamesBack: false });
});

// ---------- Sixth pass (G6): the tests the checks asked for ----------

test('a cable that drops five times in an hour (another device number each time, the same disk) is never marked as an identity that keeps changing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cable = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, dev: '7/100:5' });
  await cable.sm.applyAndWait();
  let there = true;
  cable.sm.mounted = () => there;
  for (const dev of ['8/100:5', '9/100:5', '10/100:5', '11/100:5', '12/100:5']) {
    there = false;
    await cable.sm.checkDisks();
    while (cable.sm.running) await cable.sm.running.catch(() => {});
    there = true;
    cable.w.dev = dev;
    await after(t, cable.sm, 60_000);
    assert.equal(cable.sm.phase, 'ready', cable.sm.error ?? '');
  }
  assert.equal(cable.sm.lookReport()[0].keptTimes, 6, 'each return was kept as a look');
  assert.deepEqual((await cable.sm.status()).diskLookChurn, [], 'a disk that dropped off five times is marked as changing identity');
});

test('the minute check\'s half-hour look: another disk that takes the path while the Mac answers late and says nothing stops the engines, and nothing is kept of that look', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const store = new Map<string, unknown>();
  const { sm, w, made } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devA' });
  await sm.applyAndWait();
  assert.equal(sm.phase, 'ready');
  const kept = JSON.stringify(looks(store));
  const madeBefore = made.length;
  fs.rmSync(calls, { force: true });
  // Half an hour on, the same device: the Mac is asked, answers late with nothing, and meanwhile another disk took the path.
  now += 31 * 60_000;
  sm.diskInfo = async () => {
    w.dev = 'devB';
    return { mountPoint: null, uuid: null, name: null };
  };
  await sm.checkDisks();
  while (sm.running) await sm.running.catch(() => {});
  assert.notEqual(sm.phase, 'ready', 'the engines go on with another disk at the library\'s path');
  assert.match(sm.error ?? '', /^library_disk_unknown/);
  assert.ok(docker().some((l) => /compose .* stop/.test(l)), 'the engines were not stopped');
  assert.equal(made.length, madeBefore, 'a folder was made');
  assert.equal(JSON.stringify(looks(store)), kept, 'the look of that moment was kept');
});

test('a disk that takes the path while the start rules on the library\'s folders (the Mac silent, no look kept) is not gone on with', async (t) => {
  const store = new Map<string, unknown>();
  const { sm, w, made } = await make(t, { uuid: null, known: 'VOL-A', folders: LIB_FOLDERS, store, dev: 'devA' });
  // The swap comes while the start looks for copies of a library on the other disks: after the Mac's answer was read.
  sm.copiesMounted = () => {
    w.dev = 'devB';
    return [];
  };
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_unknown: Library$/);
  assert.deepEqual(made, [], 'a folder was made on the disk that took the path');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started');
  assert.equal(looks(store), null);
});

// ---------- Seventh pass (FIXES-DISKS-7.md): a look at the other disks that fails as a whole refuses the adoption ----------

type Blind = { diskLookFailed?: boolean };
const blindOf = async (sm: SM) => ((await sm.status()) as unknown as Blind).diskLookFailed;

test('a look at the other disks that fails as a whole (the Mac\'s list of disks not read) takes no disk as the library disk: nothing offered, the request refused, nothing noted, nothing started', async (t) => {
  // The old disk at the library's path, the Mac says its id; another disk at "Library 1" that the Mac says is another one.
  const { sm, known, made } = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-OTHER'] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await blindOf(sm), false);
  fs.rmSync(calls, { force: true });
  // At the tap the Mac's list of disks cannot be read: where the library disk is, is not known.
  sm.disksNow = async () => {
    throw new Error('df: exit 1');
  };
  await assert.rejects(() => sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_look_failed$/);
  assert.equal(known(), 'VOL-A', 'the other disk was noted as the library disk');
  assert.equal(Boolean(sm.running), false, 'a start was begun');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started');
  assert.deepEqual(made, []);
  // A start whose own look fails says so, so the card offers no switch.
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await blindOf(sm), true);
  // The list readable again: the owner's choice is his again.
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  assert.equal(await blindOf(sm), false);
  await sm.adoptDisk(ROOT, 'VOL-OLD');
  assert.equal(known(), 'VOL-OLD');
  while (sm.running) await sm.running.catch(() => {});
});

test('a list of disks that never comes is a look that failed: the request answers within its limit and takes nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sm, known } = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-OTHER'] } });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_changed/);
  sm.disksNow = () => new Promise(() => {});
  let out = '';
  const tap = sm.adoptDisk(ROOT, 'VOL-OLD').then(() => (out = 'adopted'), (e: Error) => (out = e.message));
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  await tap;
  assert.equal(out, 'library_disk_look_failed');
  assert.equal(known(), 'VOL-A');
});

test('the library move\'s handover with no id on file while the old disk\'s copy is mounted is the library disk: ready, its id noted (also when the move wrote the id in small letters)', async (t) => {
  for (const targetUuid of ['VOL-NEW', 'vol-new']) {
    t.mock.restoreAll();
    const { sm, known, made } = await make(t, { uuid: 'VOL-NEW', known: null, folders: LIB_FOLDERS, copies: [`${OLD_COPY}`], move: { phase: 'done', source: MOUNT, targetUuid } });
    await sm.applyAndWait();
    assert.equal(sm.phase, 'ready', `${targetUuid}: ${sm.error}`);
    assert.equal(known(), 'VOL-NEW', targetUuid);
    assert.ok(made.length > 0, 'the library\'s folders were not made');
    assert.equal(((await sm.status()) as unknown as { diskUnnoted: boolean }).diskUnnoted, false);
  }
});

test('a start that did not note the disk at the library\'s path names the other disk that holds a copy, as the Library disks card shows it', async (t) => {
  const { sm } = await make(t, { uuid: 'VOL-OLD', known: null, folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] }, copies: [`${OLD_COPY}`] });
  sm.disksNow = disksWith(true);
  await assert.rejects(() => sm.applyAndWait(), /library_disk_unknown/);
  const st = (await sm.status()) as unknown as { diskUnnoted: boolean; diskUnnotedCopy: string | null };
  assert.deepEqual([st.diskUnnoted, st.diskUnnotedCopy], [true, 'Library old']);
  // Any other refusal: none.
  t.mock.restoreAll();
  const other = await make(t, { uuid: 'VOL-B', known: 'VOL-A', folders: LIB_FOLDERS, copies: [`${OLD_COPY}`] });
  await assert.rejects(() => other.sm.applyAndWait(), /library_disk_changed/);
  assert.equal(((await other.sm.status()) as unknown as { diskUnnotedCopy: string | null }).diskUnnotedCopy, null);
});

// ---------- Eighth pass (FIXES-DISKS-8.md): a list of disks that is empty, or misses what was just seen, is a look that failed ----------

/** The old disk at the library's path and the library disk at "Library 1": the start refused, the card says where it is. */
async function placeTaken(t: TestContext) {
  const r = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...AWAY_FOLDERS], byMount: { [AWAY]: ['VOL-A'] } });
  r.sm.disksNow = disksWith(true);
  await assert.rejects(() => r.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal((await elsewhereOf(r.sm))?.mount, 'Library 1');
  fs.rmSync(calls, { force: true });
  return r;
}
const refusedBlind = async (r: Awaited<ReturnType<typeof placeTaken>>, world: string) => {
  await assert.rejects(() => r.sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_look_failed$/, world);
  assert.equal(r.known(), 'VOL-A', `${world}: the other disk was noted as the library disk`);
  assert.equal(Boolean(r.sm.running), false, `${world}: a start was begun`);
  assert.ok(!docker().some((l) => / up /.test(l)), `${world}: the engines were started on that disk`);
  assert.deepEqual(r.made, [], world);
};

test('a list of disks the Mac answers with no disk in it is a look that failed: "This is the library disk now" is refused, the id on file stays, the engines are not started on that disk', async (t) => {
  const r = await placeTaken(t);
  // At the tap the Mac's tool exits well and nothing in its answer is a disk, while the disk at the library's path is mounted.
  r.sm.disksNow = async () => [];
  await refusedBlind(r, 'an empty list');
  // A start whose own look gets such a list says so too, so the card offers no switch.
  await assert.rejects(() => r.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await blindOf(r.sm), true);
  assert.equal(await elsewhereOf(r.sm), null);
});

test('a list of disks that holds other disks and not the one mounted at the library\'s path is a look that failed too', async (t) => {
  const r = await placeTaken(t);
  // The Mac's own disk and a spare one are listed; the disk at /Volumes/Library, mounted at this moment, is not.
  r.sm.disksNow = async () => [
    { device: '/dev/disk3s1', mountPoint: '/', name: 'Macintosh HD', sizeBytes: 5e11, usedBytes: 2e11, availableBytes: 3e11, external: false, libraryRoot: '/CineHarbor', fsType: 'apfs', readOnly: false },
    { device: '/dev/disk6s1', mountPoint: '/Volumes/Fast SSD', name: 'Fast SSD', sizeBytes: 2e12, usedBytes: 1e11, availableBytes: 1.9e12, external: true, libraryRoot: '/Volumes/Fast SSD/CineHarbor', fsType: 'apfs', readOnly: false },
  ];
  await refusedBlind(r, 'a list without the root\'s own mount');
  // The list whole again: the look sees the library disk where it is, and that refusal is the one given.
  r.sm.disksNow = disksWith(true);
  await assert.rejects(() => r.sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_elsewhere$/);
});

test('a library disk that is not connected is looked for with the list as it is: a list without its mount is no failed look', async (t) => {
  // Only a leftover folder at the library's path: the root is not mounted, so the list rightly holds no disk there.
  const { sm } = await make(t, { uuid: null, known: 'VOL-A', folders: AWAY_FOLDERS, byMount: { [AWAY]: ['VOL-A'] } });
  sm.mounted = (p) => !p.startsWith(MOUNT + '/') && p !== MOUNT;
  sm.disksNow = disksWith(false);
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_missing: Library$/);
  assert.equal(await blindOf(sm), false);
  assert.equal((await elsewhereOf(sm))?.mount, 'Library 1');
});

test('anything that goes wrong inside the look at the other disks, not only the list, is a look that failed: nothing is taken', async (t) => {
  const r = await placeTaken(t);
  // The list is read; what is asked next (which disks are known to be something else) throws.
  (r.sm as unknown as { notTheLibrary: () => string[] }).notTheLibrary = () => {
    throw new Error('the state store cannot be read');
  };
  await refusedBlind(r, 'a throw inside the look');
});

// ---------- The erase round, first step (FIXES-ERASE-DRAFT.md F3): the library disk under a wholly different name ----------

const ELSE = '/Volumes/Spare SSD';
const ELSE_FOLDERS = [`${ELSE}/CineHarbor/.downloads`, `${ELSE}/CineHarbor/Movies`];
/** The disk at the library's path, and one mounted under a name that has nothing of the library disk's. */
const disksElse = async () => [
  { device: '/dev/disk8s1', mountPoint: MOUNT, name: 'Library', sizeBytes: 4e12, usedBytes: 1e12, availableBytes: 3e12, external: true, libraryRoot: ROOT, fsType: 'exfat', readOnly: false },
  { device: '/dev/disk9s1', mountPoint: ELSE, name: 'Spare SSD', sizeBytes: 24e12, usedBytes: 11e12, availableBytes: 13e12, external: true, libraryRoot: `${ELSE}/CineHarbor`, fsType: 'exfat', readOnly: false },
];

test('the library disk mounted under a wholly different name, its id not said by the Mac, with the library\'s folders on it: no other disk is taken in its place, and the next minute decides', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The library disk (VOL-A) was renamed by hand to "Spare SSD"; another disk holds /Volumes/Library. The Mac is silent about "Spare SSD".
  const r = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...ELSE_FOLDERS], byMount: { [ELSE]: [null] } });
  r.sm.disksNow = disksElse;
  await assert.rejects(() => r.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  // The card is told, so "This is the library disk now" is not offered.
  assert.deepEqual(await maybeOf(r.sm), { root: ROOT, mount: 'Spare SSD' });
  assert.equal(await elsewhereOf(r.sm), null);
  fs.rmSync(calls, { force: true });
  await assert.rejects(() => r.sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_maybe_elsewhere: Spare SSD$/);
  assert.equal(r.known(), 'VOL-A', 'the other disk was noted as the library disk');
  assert.equal(Boolean(r.sm.running), false, 'a start was begun');
  assert.ok(!docker().some((l) => / up /.test(l)), 'the engines were started on the other disk');
  assert.deepEqual(r.made, []);
  // A minute later the Mac says it is the library disk: it is said where it is, and the adoption stays refused.
  r.w.byMount[ELSE] = ['VOL-A'];
  await after(t, r.sm, 60_000);
  assert.equal((await elsewhereOf(r.sm))?.mount, 'Spare SSD');
  assert.equal(await maybeOf(r.sm), null);
  await assert.rejects(() => r.sm.adoptDisk(ROOT, 'VOL-OLD'), /^Error: library_disk_elsewhere$/);
  // Or that it is another disk (the old disk of a move, under any name, its id said): the owner's choice is his again.
  r.w.byMount[ELSE] = ['VOL-COPY'];
  await after(t, r.sm, 60_000);
  assert.equal(await maybeOf(r.sm), null);
  await r.sm.adoptDisk(ROOT, 'VOL-OLD');
  assert.equal(r.known(), 'VOL-OLD');
  while (r.sm.running) await r.sm.running.catch(() => {});
});

test('a disk under another name whose id the Mac does not say stops no adoption when the library\'s folders are not on it, or when it is a library copy\'s target or another library disk', async (t) => {
  // No library folders on it (an empty disk, a disk of photos).
  const bare = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, `${ELSE}/CineHarbor/Movies`], byMount: { [ELSE]: [null] } });
  bare.sm.disksNow = disksElse;
  await assert.rejects(() => bare.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await maybeOf(bare.sm), null);
  await bare.sm.adoptDisk(ROOT, 'VOL-OLD');
  assert.equal(bare.known(), 'VOL-OLD');
  while (bare.sm.running) await bare.sm.running.catch(() => {});
  // The target of a library copy that runs: it has the library's folders, and is known to be another disk.
  t.mock.restoreAll();
  const copy = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...ELSE_FOLDERS], byMount: { [ELSE]: [null] } });
  copy.sm.disksNow = disksElse;
  (copy.sm as unknown as { notTheLibrary: () => string[] }).notTheLibrary = () => [ELSE];
  await assert.rejects(() => copy.sm.applyAndWait(), /^Error: library_disk_changed: Library$/);
  assert.equal(await maybeOf(copy.sm), null);
  // Another library disk at its own place: it holds Movies and TV by right.
  t.mock.restoreAll();
  const xr = `${ELSE}/CineHarbor`;
  const extra = await make(t, { uuid: 'VOL-OLD', known: 'VOL-A', folders: [...LIB_FOLDERS, ...ELSE_FOLDERS], extras: [xr], extraKnown: { [xr]: 'VOL-X' }, byMount: { [ELSE]: [null] } });
  extra.sm.disksNow = disksElse;
  await assert.rejects(() => extra.sm.applyAndWait(), /library_disk_/);
  assert.equal(await maybeOf(extra.sm), null);
});

test('one of the other library disks under a wholly different name, its id not said: its Movies or TV folder there is enough to take no disk in its place', async (t) => {
  const xr = '/Volumes/Fast SSD/CineHarbor';
  const xm = '/Volumes/Fast SSD';
  // Another disk holds "Fast SSD"; the library's own Fast SSD is mounted as "Spare SSD", a TV folder on it, the Mac silent.
  const r = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: [...LIB_FOLDERS, `${xr}/Movies`, `${ELSE}/CineHarbor/TV`], extras: [xr], extraKnown: { [xr]: 'VOL-X' }, byMount: { [xm]: ['VOL-Y'], [ELSE]: [null] } });
  r.sm.disksNow = async () => [...(await disksElse()), { device: '/dev/disk7s1', mountPoint: xm, name: 'Fast SSD', sizeBytes: 2e12, usedBytes: 1e11, availableBytes: 1.9e12, external: true, libraryRoot: xr, fsType: 'apfs', readOnly: false }];
  await assert.rejects(() => r.sm.applyAndWait(), /^Error: library_disk_changed: Fast SSD$/);
  assert.deepEqual(await maybeOf(r.sm), { root: xr, mount: 'Spare SSD' });
  await assert.rejects(() => r.sm.adoptDisk(xr, 'VOL-Y'), /^Error: library_disk_maybe_elsewhere: Spare SSD$/);
});

test('with the library disk not connected at all, a list of disks the Mac answers with no disk in it is a look that failed, not "nowhere else"', async (t) => {
  // Only a leftover folder at the library's path: no library root is mounted, so nothing else shows that the list is empty by a fault.
  const { sm } = await make(t, { uuid: null, known: 'VOL-A', folders: AWAY_FOLDERS, byMount: { [AWAY]: ['VOL-A'] } });
  sm.mounted = (p) => !p.startsWith(MOUNT + '/') && p !== MOUNT;
  sm.disksNow = async () => [];
  await assert.rejects(() => sm.applyAndWait(), /^Error: library_disk_missing: Library$/);
  assert.equal(await blindOf(sm), true);
  assert.equal(await elsewhereOf(sm), null);
});

test('a docker host that refuses the long form at the start: the next start writes the short form and the engines run', async (t) => {
  const { longBindsWanted, bindsStartFailed, BINDS_KEY } = await import('../src/system/placementstage.ts');
  const { COMPOSE_FILE } = await import('../src/stack/layout.ts');
  const store = new Map<string, unknown>([[BINDS_KEY, { phase: 'applying', since: 1 }]]);
  const { sm } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store });
  const get = <T,>(k: string) => (store.get(k) as T) ?? null;
  const m = sm as unknown as { longBinds: () => boolean; longBindsFailed: (why: string) => void; retryAfterMs: number; retryPauseMs: number; quickRetryMs: number };
  m.longBinds = () => longBindsWanted(get);
  m.longBindsFailed = (why) => bindsStartFailed({ get, set: (k, v) => void store.set(k, v) }, why, 5);
  m.retryPauseMs = 0;
  m.quickRetryMs = 0;
  fs.writeFileSync(rejectLong, '');
  try {
    await assert.rejects(() => sm.applyAndWait());
    assert.equal((store.get(BINDS_KEY) as { phase: string }).phase, 'failed');
    assert.match((store.get(BINDS_KEY) as { why: string }).why, /did not start with the long form/);
    assert.equal(longBindsWanted(get), false);
    // The next start: the short form, and the engines run.
    await sm.applyAndWait();
    assert.equal(sm.phase, 'ready');
    assert.doesNotMatch(fs.readFileSync(COMPOSE_FILE, 'utf8'), /create_host_path/);
  } finally {
    fs.rmSync(rejectLong, { force: true });
  }
});

test('the long form is made again one engine at a time, each alone and waited for, the download program last; one that fails ends the start there, and the next start writes the short form', async (t) => {
  const { longBindsWanted, bindsStartFailed, BINDS_KEY, BINDS_ONE_BY_ONE } = await import('../src/system/placementstage.ts');
  const { COMPOSE_FILE } = await import('../src/stack/layout.ts');
  const store = new Map<string, unknown>([[BINDS_KEY, { phase: 'applying', since: 1 }]]);
  const { sm } = await make(t, { uuid: 'VOL-A', known: 'VOL-A', folders: LIB_FOLDERS, store });
  const get = <T,>(k: string) => (store.get(k) as T) ?? null;
  const m = sm as unknown as { longBinds: () => boolean; longBindsFailed: (why: string) => void; retryAfterMs: number; retryPauseMs: number; quickRetryMs: number; applyAndWait: (o?: { oneByOne?: readonly string[] }) => Promise<void> };
  m.longBinds = () => longBindsWanted(get);
  m.longBindsFailed = (why) => bindsStartFailed({ get, set: (k, v) => void store.set(k, v) }, why, 5);
  m.retryAfterMs = 60 * 60_000;
  m.retryPauseMs = 0;
  m.quickRetryMs = 0;
  const ups = () => docker().filter((l) => l.startsWith('compose ') && / up /.test(l));
  await m.applyAndWait({ oneByOne: BINDS_ONE_BY_ONE });
  const one = ups();
  assert.deepEqual(one.slice(0, 4).map((l) => l.split(' -d ')[1]), ['--no-deps --wait --wait-timeout 300 bazarr', '--no-deps --wait --wait-timeout 300 sonarr', '--no-deps --wait --wait-timeout 300 radarr', '--no-deps --wait --wait-timeout 300 qbittorrent']);
  assert.match(one[4], / up -d --remove-orphans --wait --wait-timeout 300$/, 'then every engine as it is');
  assert.equal(sm.phase, 'ready');
  // The host stalls on the second engine: the two after it are not touched, and nothing makes them again together.
  fs.writeFileSync(failUp, 'sonarr');
  try {
    fs.rmSync(calls, { force: true });
    store.set(BINDS_KEY, { phase: 'applying', since: 1 });
    await assert.rejects(() => m.applyAndWait({ oneByOne: BINDS_ONE_BY_ONE }), /the host did not answer/);
    assert.deepEqual(ups().map((l) => l.split(' ').pop()), ['bazarr', 'sonarr']);
    assert.equal((store.get(BINDS_KEY) as { phase: string }).phase, 'failed');
  } finally {
    fs.rmSync(failUp, { force: true });
  }
  // The next start: the short form, every engine at once as before.
  fs.rmSync(calls, { force: true });
  await m.applyAndWait();
  assert.equal(sm.phase, 'ready');
  assert.doesNotMatch(fs.readFileSync(COMPOSE_FILE, 'utf8'), /create_host_path/);
  assert.ok(!ups().some((l) => / --no-deps /.test(l) && !/qbittorrent$/.test(l)), 'no engine alone, but the download program the disk check may make again');
});
