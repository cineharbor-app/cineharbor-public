import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { compareVersions, signedMessage, Updater, verifySignature, type Manifest } from '../src/updater/updater.ts';

test('version comparison', () => {
  assert.equal(compareVersions('0.4.10', '0.4.9'), 1);
  assert.equal(compareVersions('0.5.0', '0.5.0'), 0);
  assert.equal(compareVersions('0.4.2', '1.0.0'), -1);
  assert.equal(compareVersions('0.5.0', '0.5.0-dev'), 1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
});

const keys = crypto.generateKeyPairSync('ed25519');
const pub = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const sign = (version: string, sha: string) => crypto.sign(null, Buffer.from(signedMessage(version, sha)), keys.privateKey).toString('base64');

test('signature verification rejects tampering', () => {
  const m: Manifest = { version: '9.9.9', 'darwin-arm64': { url: 'x', sha256: 'abc', signature: sign('9.9.9', 'abc') } };
  assert.equal(verifySignature(m, pub), true);
  assert.equal(verifySignature({ ...m, version: '9.9.8' }, pub), false, 'version swapped');
  assert.equal(verifySignature({ ...m, 'darwin-arm64': { ...m['darwin-arm64'], sha256: 'abd' } }, pub), false, 'package swapped');
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.equal(verifySignature(m, other), false, 'wrong key');
  assert.equal(verifySignature(m, ''), false, 'no key');
});

test('install: download, verify, switch current, keep rollback info; bad signature refused', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-'));
  const appDir = path.join(root, 'app');
  fs.mkdirSync(path.join(appDir, 'versions', '0.4.2'), { recursive: true });
  fs.symlinkSync('versions/0.4.2', path.join(appDir, 'current'));

  // Build a fake release package.
  const stage = path.join(root, 'stage', 'cineharbor-9.0.0-darwin-arm64');
  fs.mkdirSync(path.join(stage, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'VERSION'), '9.0.0\n');
  const tgz = path.join(root, 'pkg.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', path.join(root, 'stage'), 'cineharbor-9.0.0-darwin-arm64']);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');

  const server = http.createServer((_req, res) => res.end(fs.readFileSync(tgz)));
  await new Promise<void>((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/pkg.tar.gz`;

  const updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  await assert.rejects(updater.install({ version: '9.0.0', 'darwin-arm64': { url, sha256: sha, signature: sign('9.0.1', sha) } }, { exit: false }), /bad_signature/);

  const v = await updater.install({ version: '9.0.0', 'darwin-arm64': { url, sha256: sha, signature: sign('9.0.0', sha) } }, { exit: false });
  assert.equal(v, '9.0.0');
  assert.equal(fs.readlinkSync(path.join(appDir, 'current')), path.join('versions', '9.0.0'));
  assert.equal(fs.readFileSync(path.join(appDir, 'pending'), 'utf8'), '9.0.0\n0.4.2\n0\n');

  // Healthy: pending cleared, previous version kept for safety. (The new version's own process says so.)
  updater.version = '9.0.0';
  updater.confirmHealthy();
  assert.equal(fs.existsSync(path.join(appDir, 'pending')), false);
  assert.deepEqual(fs.readdirSync(path.join(appDir, 'versions')).sort(), ['0.4.2', '9.0.0']);
  server.close();
});

test('an install refused because a library switch or Organize is running says why on the update status', async () => {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-')), 'app');
  const state = new StateStore(openDb(':memory:'));
  const updater = new Updater(state, appDir, pub);
  const m: Manifest = { version: '9.0.0', 'darwin-arm64': { url: 'http://127.0.0.1:9/x', sha256: 'x', signature: sign('9.0.0', 'x') } };
  state.set('migrate', { phase: 'switching' });
  // The install route does not wait for the install: the page learns the reason from the status only.
  await assert.rejects(updater.install(m, { exit: false }), /library_switch_running/);
  assert.equal(updater.status().error, 'library_switch_running');
  assert.equal(updater.status().state, 'idle', 'nothing was downloaded');

  state.set('migrate', { phase: 'done' });
  updater.setBusyCheck(() => 'organize_running');
  await assert.rejects(updater.install(m, { exit: false }), /organize_running/);
  assert.equal(updater.status().error, 'organize_running');
});

test('once the library switch or Organize is over, the update status no longer gives it as the reason', async () => {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-')), 'app');
  const state = new StateStore(openDb(':memory:'));
  const updater = new Updater(state, appDir, pub);
  const m: Manifest = { version: '9.0.0', 'darwin-arm64': { url: 'http://127.0.0.1:9/x', sha256: 'x', signature: sign('9.0.0', 'x') } };
  state.set('migrate', { phase: 'switching' });
  await assert.rejects(updater.install(m, { exit: false }), /library_switch_running/); // the 6-hourly automatic install
  // The switch ends; no check runs until the next 6-hourly tick, but the banner polls the status every minute.
  state.set('migrate', { phase: 'done', engineHold: false, plexStopped: false });
  assert.equal(updater.status().error, null);

  let organizing = true;
  updater.setBusyCheck(() => (organizing ? 'organize_running' : null));
  await assert.rejects(updater.install(m, { exit: false }), /organize_running/);
  assert.equal(updater.status().error, 'organize_running', 'said while Organize still runs');
  organizing = false;
  assert.equal(updater.status().error, null);
});

test('once the erase of a disk is over, the update status no longer says that a disk is being erased', async () => {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-')), 'app');
  const state = new StateStore(openDb(':memory:'));
  const updater = new Updater(state, appDir, pub);
  const m: Manifest = { version: '9.0.0', 'darwin-arm64': { url: 'http://127.0.0.1:9/x', sha256: 'x', signature: sign('9.0.0', 'x') } };
  let erasing = true;
  updater.setBusyCheck(() => (erasing ? 'disk_erase_running' : null));
  await assert.rejects(updater.install(m, { exit: false }), /disk_erase_running/);
  assert.equal(updater.status().error, 'disk_erase_running', 'said while the erase still runs');
  // The erase ends; the next check may be six hours away, and the card reads the status every minute.
  erasing = false;
  assert.equal(updater.status().error, null);
});

/** An installed CineHarbor with these version folders, `current` pointing at one, and maybe a `pending`. */
function appWith(versions: string[], current: string, pending?: string) {
  const appDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-')), 'app');
  for (const v of versions) fs.mkdirSync(path.join(appDir, 'versions', v), { recursive: true });
  fs.symlinkSync(path.join('versions', current), path.join(appDir, 'current'));
  if (pending) fs.writeFileSync(path.join(appDir, 'pending'), pending);
  return appDir;
}
const left = (appDir: string) => fs.readdirSync(path.join(appDir, 'versions')).sort(compareVersions);

test('the pending of a version installed within the first 90 seconds survives the health check of the version still running', () => {
  // 0.4.2 runs; 9.0.0 was put in place at its 60th second, and its restart waits (a viewing, Organize).
  const appDir = appWith(['0.4.2', '9.0.0'], '9.0.0', '9.0.0\n0.4.2\n0\n');
  const updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  updater.version = '0.4.2';
  updater.confirmHealthy(); // 0.4.2's own 90 s
  assert.equal(fs.readFileSync(path.join(appDir, 'pending'), 'utf8'), '9.0.0\n0.4.2\n0\n', 'the new version is still on trial');
  assert.deepEqual(left(appDir), ['0.4.2', '9.0.0'], 'the new version and its way back are both kept');
});

test('a health check keeps the way back of a version on trial and still cleans up the older versions', () => {
  // A higher version (0.5.0) was rolled back once; 0.4.2 runs, and 9.0.0 waits for its restart.
  let appDir = appWith(['0.4.0', '0.4.1', '0.4.2', '0.5.0', '9.0.0'], '9.0.0', '9.0.0\n0.4.2\n0\n');
  let updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  updater.version = '0.4.2';
  updater.confirmHealthy();
  assert.equal(fs.existsSync(path.join(appDir, 'pending')), true);
  assert.deepEqual(left(appDir), ['0.4.2', '0.5.0', '9.0.0'], 'the folder the launcher rolls back to is kept; the older ones go');

  // The new version's own process, once it has stayed up: its pending goes, and the old versions with it.
  appDir = appWith(['0.4.0', '0.4.1', '0.4.2', '9.0.0'], '9.0.0', '9.0.0\n0.4.2\n1\n');
  updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  updater.version = '9.0.0';
  updater.confirmHealthy();
  assert.equal(fs.existsSync(path.join(appDir, 'pending')), false, 'confirmed');
  assert.deepEqual(left(appDir), ['0.4.2', '9.0.0']);
});

test('a stale pending of an install that failed before current switched is removed by the running version', () => {
  // 9.0.0 was unpacked and its pending written, then the install failed before `current` was switched: 0.4.2
  // runs and stays `current`. Left alone, every start would count against 9.0.0, and the 4th would mark it
  // rolled back.
  const appDir = appWith(['0.4.2', '9.0.0'], '0.4.2', '9.0.0\n0.4.2\n1\n');
  const updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  updater.version = '0.4.2';
  updater.confirmHealthy();
  assert.equal(fs.existsSync(path.join(appDir, 'pending')), false, 'the version that runs is confirmed');
});

test('a pending that cannot be read is left alone and nothing is cleaned up', () => {
  // "Could not find out" means "do not": a pending the health check cannot read may name a version on trial.
  const appDir = appWith(['0.4.0', '0.4.1', '0.4.2'], '0.4.2');
  fs.mkdirSync(path.join(appDir, 'pending')); // read fails (EISDIR), not "there is none"
  const updater = new Updater(new StateStore(openDb(':memory:')), appDir, pub);
  updater.version = '0.4.2';
  updater.confirmHealthy();
  assert.equal(fs.existsSync(path.join(appDir, 'pending')), true, 'left as it is');
  assert.deepEqual(left(appDir), ['0.4.0', '0.4.1', '0.4.2'], 'no version folder removed');
});
