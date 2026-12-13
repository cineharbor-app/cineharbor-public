import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { signedMessage, Updater, type Manifest } from '../src/updater/updater.ts';

// Two packages from one code: the public one, with no private site,
// and the owner's, with a private site. Today's channels (/beta, /stable) carry the owner's; the public one is under /public/.
const keys = crypto.generateKeyPairSync('ed25519');
const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const manifest = (version: string): Manifest => ({
  version,
  'darwin-arm64': { url: `http://127.0.0.1:9/${version}.tar.gz`, sha256: 'x', signature: crypto.sign(null, Buffer.from(signedMessage(version, 'x')), keys.privateKey).toString('base64') },
});

/** The update site, faked at fetch: every URL asked for, each answered with a newer version. */
function site() {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    asked.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify(manifest('0.2.0')), { status: 200 });
  }) as typeof fetch;
  return { asked, restore: () => (globalThis.fetch = real) };
}

const updater = (o: { hasSites: boolean; siteInUse: () => boolean | null }, store = new StateStore(openDb(':memory:'))) => ({ store, u: new Updater(store, '/nonexistent', pub, o) });

test('a public build asks only the public channels', async (t) => {
  const s = site();
  t.after(s.restore);
  const { u, store } = updater({ hasSites: false, siteInUse: () => true });
  await u.check();
  store.set('update.channel', 'beta');
  await u.check();
  assert.deepEqual(s.asked, ['/public/stable/manifest.json', '/public/beta/manifest.json']);
  assert.equal(u.status().packages, 'public');
});

test("the owner's build on a Mac where the site is set up stays on today's channels, also once the site's login is gone", async (t) => {
  const s = site();
  t.after(s.restore);
  let used: boolean | null = true;
  const { u } = updater({ hasSites: true, siteInUse: () => used });
  await u.check();
  // The login cleared, the site's records gone: a Mac that had the site once never drops its guards (its torrents still owe).
  used = false;
  await u.check();
  assert.deepEqual(s.asked, ['/stable/manifest.json', '/stable/manifest.json']);
  assert.equal(u.status().packages, 'private');
});

test("the owner's build on a Mac that never set the site up moves to the public packages", async (t) => {
  const s = site();
  t.after(s.restore);
  const { u, store } = updater({ hasSites: true, siteInUse: () => false });
  store.set('update.channel', 'beta');
  await u.check();
  assert.deepEqual(s.asked, ['/public/beta/manifest.json']);
  assert.equal(u.status().packages, 'public');
});

test("a Mac where it could not be told whether the site is set up keeps today's channels", async (t) => {
  const s = site();
  t.after(s.restore);
  const { u } = updater({ hasSites: true, siteInUse: () => null });
  await u.check();
  const { u: u2 } = updater({
    hasSites: true,
    siteInUse: () => {
      throw new Error('the store could not be read');
    },
  });
  await u2.check();
  assert.deepEqual(s.asked, ['/stable/manifest.json', '/stable/manifest.json']);
});

test('a Mac that set the site up after it began asking the public channels goes back to the owner\'s, for good', async (t) => {
  const s = site();
  t.after(s.restore);
  let used: boolean | null = false;
  const { u } = updater({ hasSites: true, siteInUse: () => used });
  await u.check();
  used = true;
  await u.check();
  used = false;
  await u.check();
  assert.deepEqual(s.asked, ['/public/stable/manifest.json', '/stable/manifest.json', '/stable/manifest.json']);
});

test("the owner's build on a Mac without the site keeps its own channel while the public one has nothing to give (not up yet, or not reached)", async (t) => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const p = new URL(String(url)).pathname;
    asked.push(p);
    if (p.startsWith('/public/')) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(manifest('0.2.0')), { status: 200 });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = real));
  const { u } = updater({ hasSites: true, siteInUse: () => false });
  const m = await u.check();
  assert.equal(m?.version, '0.2.0');
  assert.deepEqual(asked, ['/public/stable/manifest.json', '/stable/manifest.json']);
  assert.equal(u.status().error, null);
});

test("the owner's Mac never installs a public package, not even one it was offered before the site was set up", async () => {
  const { default: fs } = await import('node:fs');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const { default: http } = await import('node:http');
  const { execFileSync } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-flavour-'));
  const appDir = path.join(root, 'app');
  fs.mkdirSync(path.join(appDir, 'versions', '0.4.2'), { recursive: true });
  fs.symlinkSync('versions/0.4.2', path.join(appDir, 'current'));
  // A public package, as build-release.sh makes it in the public copy: its installer takes the public packages.
  const stage = path.join(root, 'stage', 'cineharbor-9.0.0-darwin-arm64');
  fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'VERSION'), '9.0.0\n');
  fs.writeFileSync(path.join(stage, 'install.sh'), '#!/bin/bash\nPACKAGES_ROOT="public/"\n');
  const tgz = path.join(root, 'pkg.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', path.join(root, 'stage'), 'cineharbor-9.0.0-darwin-arm64']);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
  const server = http.createServer((_req, res) => res.end(fs.readFileSync(tgz)));
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as { port: number }).port;
  const signed = (url: string): Manifest => ({ version: '9.0.0', 'darwin-arm64': { url, sha256: sha, signature: crypto.sign(null, Buffer.from(signedMessage('9.0.0', sha)), keys.privateKey).toString('base64') } });
  try {
    const owner = new Updater(new StateStore(openDb(':memory:')), appDir, pub, { hasSites: true, siteInUse: () => true });
    // Named under /public/: refused before anything is downloaded.
    await assert.rejects(owner.install(signed(`http://127.0.0.1:${port}/public/releases/pkg.tar.gz`), { exit: false }), /public_package/);
    // Named elsewhere, but the package is a public one: refused once it is opened.
    await assert.rejects(owner.install(signed(`http://127.0.0.1:${port}/releases/pkg.tar.gz`), { exit: false }), /public_package/);
    assert.equal(fs.readlinkSync(path.join(appDir, 'current')), 'versions/0.4.2');
    // A Mac without the site takes it.
    const other = new Updater(new StateStore(openDb(':memory:')), appDir, pub, { hasSites: true, siteInUse: () => false });
    assert.equal(await other.install(signed(`http://127.0.0.1:${port}/public/releases/pkg.tar.gz`), { exit: false }), '9.0.0');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Mac seen with the site leaves a mark in its data folder, which the public installer refuses to install over", async () => {
  const { default: fs } = await import('node:fs');
  const { default: os } = await import('node:os');
  const { default: path } = await import('node:path');
  const s = site();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-mark-'));
  try {
    const mark = path.join(dir, 'private-packages');
    const u = new Updater(new StateStore(openDb(':memory:')), '/nonexistent', pub, { hasSites: true, siteInUse: () => true, mark });
    await u.check();
    assert.ok(fs.existsSync(mark));
    // Gone (a cleanup by hand): written again at the next check of a Mac already known.
    fs.rmSync(mark);
    await u.check();
    assert.ok(fs.existsSync(mark));
    const none = path.join(dir, 'none');
    await new Updater(new StateStore(openDb(':memory:')), '/nonexistent', pub, { hasSites: true, siteInUse: () => false, mark: none }).check();
    assert.equal(fs.existsSync(none), false);
  } finally {
    s.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a store that cannot be read is the owner's package", async (t) => {
  const s = site();
  t.after(s.restore);
  const store = new StateStore(openDb(':memory:'));
  store.get = (() => {
    throw new Error('not readable');
  }) as never;
  const u = new Updater(store, '/nonexistent', pub, { hasSites: true, siteInUse: () => false });
  assert.equal(u.packages, 'private');
});

test('the sites together: set up when any says so, not when every one says no, could not tell otherwise', async () => {
  const { siteInUse, useSitesForTest } = await import('../src/sites/index.ts');
  const c = { secrets: {} as never, get: () => null };
  const s = (inUse?: () => boolean | null) => ({ id: 'x', inUse }) as never;
  const cases: [unknown[], boolean | null][] = [
    [[], false],
    [[s(() => false)], false],
    [[s(() => false), s(() => true)], true],
    [[s(() => false), s()], null],
    [[s(() => { throw new Error('x'); })], null],
    [[s(() => null), s(() => true)], true],
  ];
  for (const [list, want] of cases) {
    const undo = useSitesForTest(list as never);
    try {
      assert.equal(siteInUse(c), want);
    } finally {
      undo();
    }
  }
});

// ── The owner's packages under a name nobody can guess (0.9.420) ──

const ROOT = `p-${'ab12'.repeat(8)}/`;

test("the owner's build asks the channels under its own root, the name its package was built with", async (t) => {
  const s = site();
  t.after(s.restore);
  const { u, store } = updater({ hasSites: true, siteInUse: () => true, privateRoot: ROOT } as never);
  await u.check();
  store.set('update.channel', 'beta');
  await u.check();
  assert.deepEqual(s.asked, [`/${ROOT}stable/manifest.json`, `/${ROOT}beta/manifest.json`]);
});

test('a root that is not of its own shape is not used: the channels at the top are', async (t) => {
  const s = site();
  t.after(s.restore);
  for (const bad of ['public/', '../x/', 'p-short/', `p-${'AB12'.repeat(8)}/`, ROOT.slice(0, -1)]) {
    const { u } = updater({ hasSites: true, siteInUse: () => true, privateRoot: bad } as never);
    await u.check();
  }
  assert.ok(s.asked.every((p) => p === '/stable/manifest.json'), s.asked.join(' '));
});

test("while its own root gives nothing (the first release under it, a run cut), the owner's build asks the channels at the top", async (t) => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const p = new URL(String(url)).pathname;
    asked.push(p);
    if (p.startsWith(`/${ROOT}`)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(manifest('0.2.0')), { status: 200 });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = real));
  const { u } = updater({ hasSites: true, siteInUse: () => true, privateRoot: ROOT } as never);
  assert.equal((await u.check())?.version, '0.2.0');
  assert.deepEqual(asked, [`/${ROOT}stable/manifest.json`, '/stable/manifest.json']);
});

test('a Mac moving to the public packages whose public channel gives nothing asks its own root, then the top', async (t) => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const p = new URL(String(url)).pathname;
    asked.push(p);
    if (!p.startsWith('/stable')) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(manifest('0.2.0')), { status: 200 });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = real));
  const { u } = updater({ hasSites: true, siteInUse: () => false, privateRoot: ROOT } as never);
  assert.equal((await u.check())?.version, '0.2.0');
  assert.deepEqual(asked, ['/public/stable/manifest.json', `/${ROOT}stable/manifest.json`, '/stable/manifest.json']);
});

test('the report says where the last check found its channel: the own root, the top, or the public channels', async (t) => {
  let rootUp = true;
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const p = new URL(String(url)).pathname;
    if (p.startsWith(`/${ROOT}`) && !rootUp) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(manifest('0.2.0')), { status: 200 });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = real));
  const store = new StateStore(openDb(':memory:'));
  const u = new Updater(store, '/nonexistent', pub, { hasSites: true, siteInUse: () => true, privateRoot: ROOT });
  await u.check();
  assert.equal(u.status().readFrom, 'own root');
  rootUp = false;
  await u.check();
  assert.equal(u.status().readFrom, 'top');
  // Kept across a restart: a report made right after one says where the last check read.
  assert.equal(new Updater(store, '/nonexistent', pub, { hasSites: true, siteInUse: () => true, privateRoot: ROOT }).status().readFrom, 'top');
  const p = new Updater(new StateStore(openDb(':memory:')), '/nonexistent', pub, { hasSites: false, siteInUse: () => null });
  await p.check();
  assert.equal(p.status().readFrom, 'public');
});

test("State now's Updates line says where the last check read, and a Mac on the public packages, from the updater's own status", async () => {
  const { readStateNow } = await import('../src/system/statenow.ts');
  const parts = (status: Record<string, unknown>) => ({
    state: { get: () => null },
    stack: { holds: () => [] as string[], status: async () => ({ phase: 'ready' }) },
    updater: { status: () => ({ state: 'idle', channel: 'beta', ...status }) },
    organizer: { status: () => ({ phase: 'idle' }) },
  });
  const line = async (s: Record<string, unknown>) => (await readStateNow(parts(s) as never)).find((l) => l.machine === 'Updates')!;
  const own = await line({ packages: 'private', readFrom: 'own root' });
  assert.equal(own.detail, 'read from its own root');
  const pub2 = await line({ packages: 'public', readFrom: 'public' });
  assert.match(pub2.state, /the public packages/);
  assert.equal(pub2.detail, 'read from the public channels');
});

test("the owner's own install command is given only by its own route, and only on a build with its root: never in the status, State now or the report", async () => {
  const Fastify = (await import('fastify')).default;
  const { updateRoutes } = await import('../src/routes/updates.ts');
  const make = async (choice: object) => {
    const app = Fastify();
    const u = new Updater(new StateStore(openDb(':memory:')), '/nonexistent', pub, choice as never);
    await app.register(updateRoutes, { updater: u });
    return { app, u };
  };
  const own = await make({ hasSites: true, siteInUse: () => true, privateRoot: ROOT });
  const r = await own.app.inject({ url: '/api/update/own-installer' });
  assert.equal(r.statusCode, 200);
  const cmd = r.json().command as string;
  assert.match(cmd, new RegExp(`^curl -fsSL https://\\S+/${ROOT}install\\.sh \\| bash$`));
  // The root is in no other answer: the status (which the report and State now print) leaves it out.
  assert.ok(!JSON.stringify(own.u.status()).includes(ROOT.slice(0, -1)));
  assert.ok(!(await own.app.inject({ url: '/api/update/status' })).body.includes(ROOT.slice(0, -1)));
  for (const choice of [{ hasSites: false, siteInUse: () => null }, { hasSites: true, siteInUse: () => true }, { hasSites: true, siteInUse: () => true, privateRoot: 'x/' }]) {
    const { app } = await make(choice);
    assert.deepEqual((await app.inject({ url: '/api/update/own-installer' })).json(), { command: null });
  }
});
