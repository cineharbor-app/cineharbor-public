import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { signedMessage, Updater, type Manifest } from '../src/updater/updater.ts';
import { updateRoutes } from '../src/routes/updates.ts';

// The running version in tests is 0.1.0-dev (config.ts): 0.2.0 is newer, 0.0.9 older.
const keys = crypto.generateKeyPairSync('ed25519');
const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const manifest = (version: string): Manifest => ({
  version,
  'darwin-arm64': { url: `http://127.0.0.1:9/${version}.tar.gz`, sha256: 'x', signature: crypto.sign(null, Buffer.from(signedMessage(version, 'x')), keys.privateKey).toString('base64') },
});

/**
 * The update site, faked at fetch: each channel's manifest, and every URL asked for. A channel set to
 * 'hold' answers only when `release()` is called (or fails at `fail()`), to cut in while a check waits; one
 * set to 'down' cannot be reached.
 */
function site(channels: Record<string, string | 'hold' | 'down'>) {
  const asked: string[] = [];
  const held: ((ok: boolean) => void)[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    asked.push(u);
    const channel = /\/([^/]+)\/manifest\.json$/.exec(u)?.[1] ?? '';
    let v = channels[channel];
    if (v === 'down') throw new TypeError('fetch failed');
    if (v === 'hold') {
      const ok = await new Promise<boolean>((r) => held.push(r));
      if (!ok) throw new TypeError('fetch failed');
      v = '0.2.0';
    }
    if (!v) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(manifest(v)), { status: 200 });
  }) as typeof fetch;
  return {
    asked,
    channelsAsked: () => asked.map((u) => /\/([^/]+)\/manifest\.json$/.exec(u)?.[1]),
    release: () => held.splice(0).forEach((r) => r(true)),
    fail: () => held.splice(0).forEach((r) => r(false)),
    /** Waits until a check is held, 2 s at most: a check that never asks the held channel fails the test, not hangs it. */
    waitHeld: async () => {
      const end = Date.now() + 2_000;
      while (!held.length) {
        if (Date.now() > end) throw new Error('the check never asked the held channel');
        await new Promise((r) => setTimeout(r, 5));
      }
    },
    restore: () => (globalThis.fetch = real),
  };
}

/** An installed app (so the 6-hourly tick runs), with its stored state. */
function world() {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-chan-')), 'app');
  fs.mkdirSync(path.join(appDir, 'versions', '0.1.0-dev'), { recursive: true });
  fs.symlinkSync('versions/0.1.0-dev', path.join(appDir, 'current'));
  const store = new StateStore(openDb(':memory:'));
  const updater = new Updater(store, appDir, pub);
  // The install itself is not under test here: only which version it was asked for.
  const installed: string[] = [];
  updater.install = (m: Manifest) => (installed.push(m.version), Promise.resolve(m.version));
  return { appDir, store, updater, installed };
}

async function server(updater: Updater) {
  const app = Fastify();
  await app.register(updateRoutes, { updater });
  return app;
}

/** Runs the first tick of the 6-hourly timer and stops the timer. */
async function tick(updater: Updater) {
  const stop = updater.start({ firstDelayMs: 0, intervalMs: 3_600_000, healthyAfterMs: 3_600_000 });
  await new Promise((r) => setTimeout(r, 50));
  stop();
}

test('a Mac that never chose gets its versions from the stable channel', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  try {
    const { updater, installed } = world();
    assert.equal(updater.status().channel, 'stable');
    await tick(updater);
    assert.deepEqual(s.channelsAsked(), ['stable']);
    assert.deepEqual(installed, ['0.2.0']);
  } finally {
    s.restore();
  }
});

test('ticking "before everyone else" makes the next check read the test channel, and unticking it the stable one', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  const { store, updater } = world();
  const app = await server(updater);
  try {
    let r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta' } });
    assert.equal(r.statusCode, 200);
    assert.equal(store.get('update.channel'), 'beta');
    // The answer is the status after the check on the new channel, so the card can tell what is on offer.
    assert.equal(r.json().channel, 'beta');
    assert.equal(r.json().latest, '0.3.0');
    await updater.check();
    r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'stable' } });
    assert.equal(r.json().latest, '0.2.0');
    await updater.check();
    assert.deepEqual(s.channelsAsked(), ['beta', 'beta', 'stable', 'stable']);
  } finally {
    s.restore();
    await app.close();
  }
});

test('a channel that is not one of the two is refused and nothing is saved', async () => {
  const s = site({ stable: '0.2.0' });
  const { store, updater } = world();
  const app = await server(updater);
  try {
    assert.throws(() => updater.setChannel('nightly'), /bad_channel/);
    for (const payload of [{ channel: 'nightly' }, { channel: 7 }, { channel: null }, { autoUpdate: false, channel: 'x' }]) {
      const r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload });
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
      assert.deepEqual(r.json(), { error: 'bad_channel' });
    }
    assert.equal(store.get('update.channel'), null);
    assert.equal(updater.autoUpdate, true, 'automatic installs untouched by the refused body');
    assert.deepEqual(s.asked, [], 'no check was started');
  } finally {
    s.restore();
    await app.close();
  }
});

test('changing the channel alone does not switch automatic installs off (and the other way round)', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  const { store, updater } = world();
  const app = await server(updater);
  try {
    await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta' } });
    assert.equal(updater.autoUpdate, true, 'still on after the channel changed');
    s.asked.length = 0;
    let r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { autoUpdate: false } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().autoUpdate, false);
    assert.equal(store.get('update.channel'), 'beta', 'the channel stays as it was');
    assert.deepEqual(s.asked, [], 'switching automatic installs does not check');
    r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'stable' } });
    assert.equal(updater.autoUpdate, false, 'still off after the channel changed');
    // The same channel again is no change: nothing is checked.
    s.asked.length = 0;
    await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'stable' } });
    assert.deepEqual(s.asked, []);
  } finally {
    s.restore();
    await app.close();
  }
});

test('a settings body that is missing or not a plain yes/no changes nothing', async () => {
  const s = site({ stable: '0.2.0' });
  const { store, updater } = world();
  const app = await server(updater);
  try {
    let r = await app.inject({ method: 'PUT', url: '/api/update/settings' });
    assert.equal(r.statusCode, 200, 'no body: nothing to change');
    for (const payload of [{ autoUpdate: 'false' }, { autoUpdate: null }, { autoUpdate: 0 }, { autoUpdate: 'no', channel: 'beta' }]) {
      r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload });
      assert.equal(r.statusCode, 400, JSON.stringify(payload));
      assert.deepEqual(r.json(), { error: 'bad_auto_update' });
    }
    assert.equal(updater.autoUpdate, true);
    assert.equal(store.get('update.channel'), null);
  } finally {
    s.restore();
    await app.close();
  }
});

test('going back to the stable channel never installs an older version than the one running', async () => {
  const s = site({ stable: '0.0.9', beta: '0.2.0' });
  const { updater, installed } = world();
  const app = await server(updater);
  try {
    updater.setChannel('beta');
    const r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'stable' } });
    assert.equal(r.json().latest, '0.0.9');
    assert.equal(r.json().available, false);
    await tick(updater);
    const install = await app.inject({ method: 'POST', url: '/api/update/install' });
    assert.equal(install.statusCode, 400);
    assert.deepEqual(install.json(), { error: 'no_update' });
    assert.deepEqual(installed, []);
  } finally {
    s.restore();
    await app.close();
  }
});

test('the version that failed to start is not offered again on the other channel either', async () => {
  const s = site({ stable: '0.2.0', beta: '0.2.0' });
  try {
    const { appDir, updater, installed } = world();
    // It failed on the stable channel and the launcher rolled back; the owner then ticks the box.
    fs.writeFileSync(path.join(appDir, 'rolled-back'), '0.2.0\n');
    updater.setChannel('beta');
    await tick(updater);
    assert.deepEqual(s.channelsAsked(), ['beta']);
    assert.deepEqual(installed, []);
    assert.equal(updater.status().rolledBack, '0.2.0');
  } finally {
    s.restore();
  }
});

test('a stored channel nobody could have chosen reads as stable', async () => {
  const s = site({ stable: '0.2.0', nightly: '0.9.0' });
  try {
    const { store, updater } = world();
    for (const v of ['nightly', '../beta', 7, { x: 1 }]) {
      store.set('update.channel', v);
      assert.equal(updater.channel, 'stable', JSON.stringify(v));
    }
    await updater.check();
    assert.deepEqual(s.channelsAsked(), ['stable']);
  } finally {
    s.restore();
  }
});

test('a check that was waiting when the channel changed leaves nothing behind and installs nothing', async () => {
  const s = site({ beta: 'hold', stable: '0.0.9' });
  try {
    const { updater, installed } = world();
    updater.setChannel('beta');
    // The 6-hourly tick asks the test channel; the owner unticks while the answer is on its way.
    const stop = updater.start({ firstDelayMs: 0, intervalMs: 3_600_000, healthyAfterMs: 3_600_000 });
    try {
      await s.waitHeld();
      updater.setChannel('stable');
      await updater.check();
      s.release();
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      // Also when the wait above failed: a timer left running would keep the test run from ending.
      stop();
    }
    assert.deepEqual(installed, [], 'the test version was not installed');
    assert.equal(updater.status().latest, '0.0.9', 'the stable answer is what is shown');
    assert.equal(updater.status().state, 'idle');
  } finally {
    s.restore();
  }
});

test('the channel cannot change while an update downloads or installs, and during the restart it changes without a check', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  const { store, updater } = world();
  const app = await server(updater);
  const inner = updater as unknown as { installing: Promise<string> | null; state: string };
  try {
    inner.installing = new Promise(() => {});
    inner.state = 'downloading';
    let r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta' } });
    assert.equal(r.statusCode, 409);
    assert.deepEqual(r.json(), { error: 'install_running' });
    assert.equal(store.get('update.channel'), null);
    // Automatic installs can still be switched meanwhile.
    r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { autoUpdate: false } });
    assert.equal(r.statusCode, 200);

    // The new version is in place and Core is about to restart: the choice is kept for the next check,
    // and the card goes on saying "Restarting".
    inner.installing = null;
    inner.state = 'restarting';
    r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta' } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().state, 'restarting');
    assert.equal(store.get('update.channel'), 'beta');
    assert.deepEqual(s.asked, []);
  } finally {
    s.restore();
    await app.close();
  }
});

test('Install answers with the version it installs, so the page waits for that one', async () => {
  const s = site({ stable: '0.2.0' });
  const { updater, installed } = world();
  const app = await server(updater);
  try {
    const r = await app.inject({ method: 'POST', url: '/api/update/install' });
    assert.deepEqual(r.json(), { ok: true, version: '0.2.0' });
    assert.deepEqual(installed, ['0.2.0']);
  } finally {
    s.restore();
    await app.close();
  }
});

test('a channel stored by hand as a bare word, not JSON, reads as stable and the check still runs', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  try {
    const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-chan-')), 'app');
    fs.mkdirSync(path.join(appDir, 'versions', '0.1.0-dev'), { recursive: true });
    fs.symlinkSync('versions/0.1.0-dev', path.join(appDir, 'current'));
    const db = openDb(':memory:');
    // What a person typing into the sqlite3 program writes: the word, without JSON's quotes.
    db.prepare("INSERT INTO state (key, value) VALUES ('update.channel', 'beta')").run();
    const updater = new Updater(new StateStore(db), appDir, pub);
    assert.equal(updater.channel, 'stable');
    assert.equal(updater.status().channel, 'stable');
    assert.equal((await updater.check())?.version, '0.2.0');
    assert.deepEqual(s.channelsAsked(), ['stable']);
  } finally {
    s.restore();
  }
});

test('a throw inside the update timer never becomes an unhandled rejection that stops Core', async () => {
  const seen: unknown[] = [];
  const onUnhandled = (err: unknown) => void seen.push(err);
  // The test runner turns an unhandled rejection into a failure of its own; listen for it instead.
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  const { updater } = world();
  try {
    updater.status = () => {
      throw new Error('the status could not be read');
    };
    // The first tick and the interval both.
    const stop = updater.start({ firstDelayMs: 0, intervalMs: 20, healthyAfterMs: 3_600_000 });
    await new Promise((r) => setTimeout(r, 70));
    stop();
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    for (const l of before) process.on('unhandledRejection', l as never);
  }
  assert.equal(seen.length, 0, 'an unhandled rejection stops Core');
});

test('Install answers with the version Core is really installing when an install is already running', async () => {
  let v = '0.2.0';
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(manifest(v)), { status: 200 })) as typeof fetch;
  const { appDir, store } = world();
  // The real install() this time; only its long download is stood in for, by one that never ends.
  const updater = new Updater(store, appDir, pub);
  const started: string[] = [];
  (updater as unknown as { doInstall: (m: Manifest) => Promise<string> }).doInstall = (m) => (started.push(m.version), new Promise(() => {}));
  const app = await server(updater);
  try {
    // The 6-hourly timer started installing 0.2.0; a newer test version came out while it downloads.
    void updater.install((await updater.check())!);
    v = '0.3.0';
    const r = await app.inject({ method: 'POST', url: '/api/update/install' });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { ok: true, version: '0.2.0' }, 'the page waits for the version that is being installed');
    assert.deepEqual(started, ['0.2.0'], 'no second install');
  } finally {
    globalThis.fetch = real;
    await app.close();
  }
});

test('after a switch whose check cannot reach the update site, the version of the channel left is not on offer', async () => {
  const s = site({ beta: '0.3.0', stable: 'down' });
  const { updater } = world();
  const app = await server(updater);
  try {
    await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta' } });
    assert.equal(updater.status().available, true);
    const r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'stable' } });
    assert.equal(r.json().available, false, 'the test version is not offered once the box is unticked');
    assert.equal(r.json().latest, null);
  } finally {
    s.restore();
    await app.close();
  }
});

test('a check of the channel left that fails after the switch does not turn the new channel\'s good check into an error', async () => {
  const s = site({ beta: 'hold', stable: '0.0.9' });
  try {
    const { updater } = world();
    updater.setChannel('beta');
    const old = updater.check();
    await s.waitHeld();
    updater.setChannel('stable');
    await updater.check();
    s.fail();
    assert.equal(await old, null);
    assert.equal(updater.status().state, 'idle');
    assert.equal(updater.status().error, null);
    assert.equal(updater.status().latest, '0.0.9');
  } finally {
    s.restore();
  }
});

test('a body refused because an install runs saves nothing, not even its automatic-install half', async () => {
  const s = site({ stable: '0.2.0', beta: '0.3.0' });
  const { store, updater } = world();
  const app = await server(updater);
  (updater as unknown as { installing: Promise<string> | null }).installing = new Promise(() => {});
  try {
    const r = await app.inject({ method: 'PUT', url: '/api/update/settings', payload: { channel: 'beta', autoUpdate: false } });
    assert.equal(r.statusCode, 409);
    assert.equal(updater.autoUpdate, true);
    assert.equal(store.get('update.channel'), null);
  } finally {
    s.restore();
    await app.close();
  }
});

test('a throw inside the update timer is written to the log as "update tick failed", with its reason', async () => {
  const { updater } = world();
  const said: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => void said.push(args.map(String).join(' '));
  try {
    updater.status = () => {
      throw new Error('the status could not be read');
    };
    const stop = updater.start({ firstDelayMs: 0, intervalMs: 3_600_000, healthyAfterMs: 3_600_000 });
    await new Promise((r) => setTimeout(r, 50));
    stop();
  } finally {
    console.error = real;
  }
  assert.deepEqual(said, ['update tick failed: the status could not be read']);
});
