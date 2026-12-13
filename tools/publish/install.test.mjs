// The installer for new users (scripts/install.sh) checks the package's signature before it installs anything, with
// the same key and message as Core's updater (core/src/updater/key.ts, verifySignature), and then that Docker runs (it
// installs none: with no Docker it stops and says to install Docker Desktop). It runs here on Linux with the Mac's
// commands faked (uname, plutil, osascript, launchctl, open, xattr, curl, docker), in a made-up home folder. The signing
// key is made here, for these tests only; the installer under test is a copy with that key in place of the real one.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..', '..');
const installer = fs.readFileSync(path.join(root, 'scripts', 'install.sh'), 'utf8');
const REAL_KEY = /^UPDATE_PUBLIC_KEY='([^']+)'$/m.exec(installer)?.[1];
// The verifier the installer writes and hands to macOS's own JavaScript (osascript -l JavaScript).
const verifierJs = installer.split("<<'VERIFYEOF'\n")[1]?.split('\nVERIFYEOF')[0] ?? '';
const verifier = new Function(`${verifierJs}\nreturn run;`)();

const needs = spawnSync('bash', ['-c', 'command -v shasum tar sed'], { encoding: 'utf8' }).status === 0 ? false : 'needs bash, shasum, tar and sed';
const test = (name, fn) => nodeTest(name, { skip: needs }, fn);

const keys = crypto.generateKeyPairSync('ed25519');
const signingKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const other = crypto.generateKeyPairSync('ed25519');
const HOST = 'https://updates.example.test';
const made = [];
process.on('exit', () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const sign = (version, sha, key = keys.privateKey) => crypto.sign(null, Buffer.from(`cineharbor:${version}:${sha}`), key).toString('base64');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The fake Mac: a home folder, a web of files served by the fake curl, a log of the faked commands, a package. */
function mac({ docker = 'running', apps = [], desktopClosed = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-test-'));
  made.push(dir);
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  const web = path.join(dir, 'web');
  const log = path.join(dir, 'log');
  for (const d of [bin, home, web, path.join(dir, 'tmp')]) fs.mkdirSync(d);
  fs.writeFileSync(log, '');
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  const logged = (name) => `echo "${name} $*" >> "${log}"\n`;
  tool('uname', '#!/bin/sh\n[ "$1" = "-m" ] && echo arm64 || echo Darwin\n');
  tool('xattr', `#!/bin/sh\n${logged('xattr')}exit 0\n`);
  // open: opening Docker Desktop starts it (unless it is one that never comes up).
  const opened = path.join(dir, 'opened');
  tool('open', `#!/bin/sh\n${logged('open')}case "$1" in *Docker.app) [ "${docker === 'desktop-closed' || desktopClosed ? 'opens' : 'never'}" = opens ] && touch "${opened}";; esac\nexit 0\n`);
  // Not loaded yet: `print` fails, and bootstrap starts the service.
  tool('launchctl', `#!/bin/sh\n${logged('launchctl')}[ "$1" = print ] && exit 1\nexit 0\n`);
  // plutil -extract <key.path> raw -o - <file>: the JSON's value, or a failure when it has none.
  tool(
    'plutil',
    `#!/usr/bin/env node
const [, , , keyPath, , , , file] = process.argv;
let v = JSON.parse(require('fs').readFileSync(file, 'utf8'));
for (const k of keyPath.split('.')) v = v == null ? undefined : v[k];
if (v === undefined || typeof v === 'object') process.exit(1);
console.log(String(v));
`,
  );
  // osascript -l JavaScript <file> <args…>: the file's run(argv), its answer printed, as macOS does.
  tool(
    'osascript',
    `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, 'osascript\\n');
const [, , , , file, ...args] = process.argv;
console.log(new Function(fs.readFileSync(file, 'utf8') + '\\nreturn run;')()(args));
`,
  );
  // curl: an address under the update server is a file of the web folder; the service's health answers at once.
  tool(
    'curl',
    `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
const url = a.find((x) => /^https?:/.test(x));
fs.appendFileSync(${JSON.stringify(log)}, 'curl ' + url + '\\n');
if (url.startsWith('http://localhost')) process.exit(0);
const file = ${JSON.stringify(web)} + '/' + url.replace(${JSON.stringify(HOST + '/')}, '');
if (!url.startsWith(${JSON.stringify(HOST + '/')}) || !fs.existsSync(file)) process.exit(22);
fs.copyFileSync(file, a[a.indexOf('-o') + 1]);
`,
  );
  // Docker, asked at a socket (`docker -H unix://<socket> info`): the program on the PATH answers for the sockets
  // listed in `answering` (and, asked with no socket, like a Docker of some other program: it always answers).
  //  'running'         Docker Desktop's socket answers;
  //  'other'           only a Docker that is neither Docker Desktop's nor OrbStack's answers;
  //  'orbstack'        OrbStack's socket answers (with `apps`: which of the two apps are on the Mac);
  //  'desktop-closed'  Docker Desktop installed and closed, answering on the second ask after it was opened;
  //  'desktop-never'   Docker Desktop that never comes up;  'none': no Docker at all.
  const sockets = { desktop: `${home}/.docker/run/docker.sock`, orbstack: `${home}/.orbstack/run/docker.sock` };
  const answering = docker === 'running' ? [sockets.desktop] : docker === 'orbstack' ? [sockets.orbstack] : [];
  const app = (name) => {
    const c = path.join(home, 'Applications', name, 'Contents');
    fs.mkdirSync(path.join(c, 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(c, 'Info.plist'), '<plist/>\n');
    return c;
  };
  for (const a of apps) app(a);
  if (docker !== 'none' && !docker.startsWith('desktop-')) {
    tool('docker', `#!/bin/sh\n${logged('docker')}[ "$1" = "-H" ] || exit 0\ncase "$2" in ${answering.map((x) => `"unix://${x}"`).join('|') || '"-"'}) exit 0;; esac\nexit 1\n`);
  }
  if (docker.startsWith('desktop-') || desktopClosed) {
    const c = app('Docker.app');
    fs.mkdirSync(path.join(c, 'Resources', 'bin'), { recursive: true });
    const count = path.join(dir, 'asked');
    fs.writeFileSync(
      path.join(c, 'Resources', 'bin', 'docker'),
      `#!/bin/sh\n${logged('docker')}[ "$2" = "unix://${sockets.desktop}" ] || exit 1\n[ -f "${opened}" ] || exit 1\nn=$(cat "${count}" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "${count}"\n[ $n -ge 2 ] || exit 1\nexit 0\n`,
      { mode: 0o755 },
    );
  }
  const script = path.join(dir, 'install.sh');
  fs.writeFileSync(script, installer.replace(`UPDATE_PUBLIC_KEY='${REAL_KEY}'`, `UPDATE_PUBLIC_KEY='${publicKey}'`));
  const m = {
    dir,
    home,
    web,
    script,
    /** A package as scripts/build-release.sh makes it, in the web folder under releases/. */
    pack(version, extra = '') {
      const stage = path.join(dir, `stage-${version}${extra}`);
      const name = `cineharbor-${version}-darwin-arm64`;
      fs.mkdirSync(path.join(stage, name, 'app'), { recursive: true });
      fs.mkdirSync(path.join(stage, name, 'bin'));
      fs.writeFileSync(path.join(stage, name, 'VERSION'), `${version}\n`);
      fs.writeFileSync(path.join(stage, name, 'app', 'cineharbor.mjs'), `// ${version}${extra}\n`);
      fs.writeFileSync(path.join(stage, name, 'bin', 'cineharbor'), '#!/bin/sh\n', { mode: 0o755 });
      fs.mkdirSync(path.join(web, 'releases'), { recursive: true });
      const tar = path.join(web, 'releases', `${name}.tar.gz`);
      assert.equal(spawnSync('tar', ['-czf', tar, '-C', stage, name]).status, 0);
      return tar;
    },
    /** The manifest as scripts/sign-manifest.mjs writes it, signed with the made-up key. */
    manifest(version, tar, where) {
      const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'sign-manifest.mjs'), version, tar, `${HOST}/releases/${path.basename(tar)}`], {
        encoding: 'utf8',
        env: { ...process.env, UPDATE_SIGNING_KEY: signingKey },
      });
      assert.equal(r.status, 0, r.stderr);
      m.put(where, JSON.parse(r.stdout));
      return JSON.parse(r.stdout);
    },
    put(where, json) {
      fs.mkdirSync(path.dirname(path.join(web, where)), { recursive: true });
      fs.writeFileSync(path.join(web, where), JSON.stringify(json, null, 2));
    },
    sockets,
    run(env = {}, { piped = false, cwd = dir, text = null, file = script } = {}) {
      fs.writeFileSync(log, '');
      // `piped`: as `curl … | bash` runs it, the script read from standard input (`text`: a script cut on the way).
      const r = spawnSync('bash', piped ? [] : [file], {
        ...(piped ? { input: text ?? fs.readFileSync(script, 'utf8') } : {}),
        cwd,
        encoding: 'utf8',
        // A docker of this machine, if any, answers nothing: its socket is one that is not there.
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: path.join(dir, 'tmp'), CINEHARBOR_UPDATES_URL: HOST, DOCKER_HOST: 'unix:///nonexistent.sock', ...env },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) };
    },
    installed: () => {
      const f = path.join(home, 'Library', 'Application Support', 'CineHarbor', 'app', 'current', 'VERSION');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : null;
    },
  };
  return m;
}

/** A call of the fake docker that asks a socket whether its Docker answers. */
const asked = (c) => /^docker -H unix:\/\/\S+ info$/.test(c);

/** Nothing was installed and nothing started: no version in place, no service, no service file. */
function nothingInstalled(m, r) {
  assert.equal(m.installed(), null, 'no version is in place');
  assert.ok(!r.calls.some((c) => c.startsWith('launchctl')), 'no service was started');
  assert.ok(!fs.existsSync(path.join(m.home, 'Library', 'LaunchAgents')), 'no service file was written');
}

test("the installer holds the key of Core's updater, the one every update is checked with", () => {
  const key = /UPDATE_PUBLIC_KEY = '([^']*)'/.exec(fs.readFileSync(path.join(root, 'core', 'src', 'updater', 'key.ts'), 'utf8'))?.[1];
  assert.ok(key, 'core/src/updater/key.ts names a key');
  assert.equal(REAL_KEY, key);
});

test('the signature check is plain JavaScript that macOS runs by itself: nothing of Node.js, nothing from the package', () => {
  assert.ok(verifierJs.length > 1000);
  assert.doesNotMatch(verifierJs, /\b(require|import|process|Buffer|TextEncoder|atob|crypto)\b/);
  assert.match(installer, /osascript -l JavaScript "\$TMP\/verify\.js"/);
});

test('the signature check agrees with Node.js on good signatures, and refuses a changed message, signature or key', () => {
  for (let i = 0; i < 6; i++) {
    const k = crypto.generateKeyPairSync('ed25519');
    const pub = k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const msg = `cineharbor:1.2.${i}:${crypto.randomBytes(32).toString('hex')}`;
    const sig = crypto.sign(null, Buffer.from(msg), k.privateKey);
    assert.equal(verifier([pub, sig.toString('base64'), msg]), 'good');
    assert.equal(verifier([pub, sig.toString('base64'), `${msg.slice(0, -1)}0`]), msg.endsWith('0') ? 'good' : 'bad');
    assert.equal(verifier([publicKey, sig.toString('base64'), msg]), 'bad', 'another key');
    for (const at of [0, 31, 32, 63]) {
      const bad = Buffer.from(sig);
      bad[at] ^= 0x01;
      assert.equal(verifier([pub, bad.toString('base64'), msg]), 'bad', `a bit changed at ${at}`);
    }
  }
  assert.equal(verifier([publicKey, '', 'x']), 'bad');
  assert.equal(verifier([publicKey, 'not base64!', 'x']), 'bad');
  assert.equal(verifier(['', sign('1.0.0', 'a'), 'cineharbor:1.0.0:a']), 'bad');
});

test('a good package from the update server is checked and installed', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const r = m.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Signature checked: CineHarbor 1\.2\.3/);
  assert.equal(m.installed(), '1.2.3');
  assert.ok(r.calls.includes('osascript'), "the signature was checked by macOS's JavaScript");
  assert.ok(r.calls.some((c) => c.startsWith('launchctl bootstrap')), 'the service was started');
});

test('a package changed on the server, with its checksum changed to match, fails the signature and nothing is installed', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const signed = m.manifest('1.2.3', tar, 'stable/manifest.json');
  m.pack('1.2.3', ' with something added');
  m.put('stable/manifest.json', { ...signed, 'darwin-arm64': { ...signed['darwin-arm64'], sha256: sha256(tar) } });
  const r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /signature is not right.*Nothing was installed/);
  nothingInstalled(m, r);
});

test('a package that does not match its manifest stops at the checksum, before the signature', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  fs.appendFileSync(tar, 'x');
  const r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /checksum mismatch/);
  assert.ok(!r.calls.includes('osascript'));
  nothingInstalled(m, r);
});

test('a manifest signed with another key, or for another version, or not signed at all, is refused', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const signed = m.manifest('1.2.3', tar, 'stable/manifest.json');
  const p = signed['darwin-arm64'];
  for (const [why, manifest, said] of [
    ['another key', { ...signed, 'darwin-arm64': { ...p, signature: sign('1.2.3', p.sha256, other.privateKey) } }, /signature is not right/],
    ['another version', { ...signed, version: '1.2.4' }, /signature is not right/],
    ['no signature', { ...signed, 'darwin-arm64': { url: p.url, sha256: p.sha256 } }, /manifest is not signed/],
  ]) {
    m.put('stable/manifest.json', manifest);
    const r = m.run();
    assert.equal(r.status, 1, `${why}: ${r.out}`);
    assert.match(r.out, said, why);
    nothingInstalled(m, r);
  }
});

test('a downloaded package is checked against the signed manifest of its version on the update server', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'releases/manifest-1.2.3.json');
  const local = path.join(m.dir, 'Downloads.tar.gz');
  fs.copyFileSync(tar, local);
  const r = m.run({ CINEHARBOR_TARBALL: local });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.calls.includes(`curl ${HOST}/releases/manifest-1.2.3.json`));
  assert.equal(m.installed(), '1.2.3');
});

test('a downloaded package with no signed manifest is not installed, unless CINEHARBOR_UNSIGNED=1 says it was built at home', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const r = m.run({ CINEHARBOR_TARBALL: tar });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /could not be checked: nothing was installed\. For a package you built yourself, add CINEHARBOR_UNSIGNED=1/);
  nothingInstalled(m, r);
  const own = m.run({ CINEHARBOR_TARBALL: tar, CINEHARBOR_UNSIGNED: '1' });
  assert.equal(own.status, 0, own.out);
  assert.match(own.out, /without checking its signature/);
  assert.equal(m.installed(), '1.2.3');
});

test('a downloaded package changed after it was signed is not installed', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'releases/manifest-1.2.3.json');
  const changed = m.pack('1.2.3', ' changed');
  const r = m.run({ CINEHARBOR_TARBALL: changed });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /checksum mismatch/);
  nothingInstalled(m, r);
});

test('with no Docker on the Mac, the installer stops after the signature check, says to install Docker Desktop, and installs nothing', () => {
  const m = mac({ docker: 'none' });
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Signature checked: CineHarbor 1\.2\.3/, 'the signature is still checked first');
  assert.match(r.out, /Nothing was installed\. Install Docker Desktop from https:\/\/www\.docker\.com\/\S+ \(free for personal use\), open it once/);
  assert.ok(!r.calls.some((c) => c.startsWith('open')), 'nothing was opened');
  assert.ok(!r.calls.some((c) => /^curl https?:\/\/(?!updates\.example\.test)/.test(c)), 'nothing was downloaded from anywhere else');
  assert.doesNotMatch(r.out, /orbstack/i);
  nothingInstalled(m, r);
  assert.ok(!fs.existsSync(path.join(m.home, 'Library', 'Application Support', 'CineHarbor')), 'no folder was made');
});

test('Docker Desktop installed but closed is opened and waited for, and then CineHarbor is installed', () => {
  const m = mac({ docker: 'desktop-closed' });
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const r = m.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Opening Docker Desktop and waiting for it \(up to 10 minutes\)/);
  assert.match(r.out, /Docker Desktop is running\./);
  const open = r.calls.findIndex((c) => c.startsWith('open ') && c.endsWith('/Applications/Docker.app'));
  assert.ok(open > r.calls.indexOf('osascript'), 'opened after the signature check');
  assert.ok(r.calls.slice(open).filter(asked).length >= 2, 'asked again until it answered');
  assert.ok(r.calls.findIndex((c) => c.startsWith('launchctl')) > open, 'the service was started only after Docker answered');
  assert.equal(m.installed(), '1.2.3');
});

test('Docker Desktop that does not come up within the limit stops the installer, and nothing is installed', () => {
  const m = mac({ docker: 'desktop-never' });
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const started = Date.now();
  const r = m.run({ CINEHARBOR_DOCKER_WAIT: '1' });
  assert.equal(r.status, 1, r.out);
  assert.ok(Date.now() - started < 60_000, 'it did not wait for ever');
  assert.ok(r.calls.some((c) => c.startsWith('open ') && c.endsWith('/Applications/Docker.app')));
  assert.match(r.out, /Docker Desktop did not start within 1 seconds\. Nothing was installed\. Open Docker Desktop/);
  nothingInstalled(m, r);
});

test('a Docker that runs already is used as it is: nothing is opened, and CineHarbor is installed', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const r = m.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Docker is running\./);
  assert.ok(r.calls.findIndex(asked) > r.calls.indexOf('osascript'), 'asked after the signature check');
  assert.ok(r.calls.filter(asked).every((c) => c === `docker -H unix://${m.sockets.desktop} info`), "asked at Docker Desktop's own socket");
  assert.deepEqual(r.calls.filter((c) => c.startsWith('open ')), ['open http://localhost:8480'], 'only the page at the end');
});

test('the installer installs no Docker host itself, and its words name none but Docker Desktop', () => {
  // OrbStack is named only to recognise an install set up before whose engines still run there (until Core moves it):
  // nothing downloads, copies or opens it, and no message says its name.
  assert.doesNotMatch(installer, /hdiutil|ditto |orbstack\.dev|\.dmg/i);
  for (const line of installer.split('\n').filter((l) => /orbstack/i.test(l))) {
    assert.doesNotMatch(line, /^\s*(say|die|open|curl|cp|mv) /, line);
  }
  assert.doesNotMatch(installer, /open [^\n]*OrbStack/);
});

test('a Docker that is not the one CineHarbor will use does not count: the installer stops with the Docker Desktop message', () => {
  // Before: any `docker info` that answered (another program's Docker, another context) passed, and Core, which
  // talks to Docker Desktop's socket on a new install, then waited for a Docker Desktop that was not there.
  const m = mac({ docker: 'other' });
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Nothing was installed\. Install Docker Desktop from/);
  assert.ok(r.calls.some(asked), 'it was asked');
  assert.ok(r.calls.filter((c) => c.startsWith('docker')).every(asked), 'only at a socket, never "whatever docker reaches"');
  nothingInstalled(m, r);
});

test("the old host's Docker counts only for an install set up before (Core moves it to Docker Desktop): a new install on a Mac with only OrbStack is told to install Docker Desktop", () => {
  const withManifest = (o) => {
    const m = mac(o);
    m.manifest('1.2.3', m.pack('1.2.3'), 'stable/manifest.json');
    return m;
  };
  // A new install, OrbStack's app the only one and its Docker running: nothing chooses OrbStack any more.
  let m = withManifest({ docker: 'orbstack', apps: ['OrbStack.app'] });
  let r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /Install Docker Desktop from/);
  assert.doesNotMatch(r.out, /orbstack/i);
  nothingInstalled(m, r);
  // Both apps on the Mac, only OrbStack running: Docker Desktop is opened and waited for.
  m = withManifest({ docker: 'orbstack', apps: ['OrbStack.app'], desktopClosed: true });
  r = m.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Opening Docker Desktop and waiting for it/);
  assert.ok(r.calls.some((c) => c.startsWith('open ') && c.endsWith('/Applications/Docker.app')));
  // An install set up before, its engines still on OrbStack: it is not stopped (Core moves it once Docker Desktop is there).
  m = withManifest({ docker: 'orbstack' });
  fs.mkdirSync(path.join(m.home, 'Library', 'Application Support', 'CineHarbor', 'data'), { recursive: true });
  fs.writeFileSync(path.join(m.home, 'Library', 'Application Support', 'CineHarbor', 'data', 'cineharbor.db'), '');
  r = m.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Docker is running\./);
  assert.doesNotMatch(r.out, /orbstack/i);
});

test('piped into bash from a folder that holds a VERSION file and an app folder, the installer still downloads and checks: the folder is nobody\'s package', () => {
  // `curl … | bash` gives the script no file of its own. Before, the folder the command was typed in was then taken
  // for "the extracted package this installer came in", and installed with no check at all.
  const m = mac();
  m.manifest('1.2.3', m.pack('1.2.3'), 'stable/manifest.json');
  const folder = path.join(m.dir, 'somewhere');
  fs.mkdirSync(path.join(folder, 'app'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'bin'));
  fs.writeFileSync(path.join(folder, 'VERSION'), '9.9.9\n');
  fs.writeFileSync(path.join(folder, 'app', 'cineharbor.mjs'), '// not a package\n');
  const r = m.run({}, { piped: true, cwd: folder });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Signature checked: CineHarbor 1\.2\.3/);
  assert.doesNotMatch(r.out, /came inside the package/);
  assert.equal(m.installed(), '1.2.3');
  // The same from a file that is not called install.sh in that folder (`bash <(curl …)` gives /dev/fd/63).
  fs.copyFileSync(m.script, path.join(folder, 'get.sh'));
  const other = m.run({}, { file: path.join(folder, 'get.sh'), cwd: folder });
  assert.match(other.out, /Signature checked: CineHarbor 1\.2\.3/);
  // The installer inside an extracted package still installs that package, saying it cannot check it.
  fs.copyFileSync(m.script, path.join(folder, 'install.sh'));
  const inside = m.run({}, { file: path.join(folder, 'install.sh'), cwd: m.dir });
  assert.equal(inside.status, 0, inside.out);
  assert.match(inside.out, /came inside the package/);
  assert.equal(m.installed(), '9.9.9');
});

test('a package whose VERSION is not three numbers is never installed, on any way in: no folder outside versions/ is touched', () => {
  // The version becomes a folder's name, and the folder of that name is removed first: ".." would remove the app's
  // own folder, with every installed version in it.
  for (const bad of ['..', '../..', '1.2.3/../..', '', '1.2', 'v1.2.3', '1.2.3 x']) {
    const m = mac();
    const appDir = path.join(m.home, 'Library', 'Application Support', 'CineHarbor', 'app');
    fs.mkdirSync(path.join(appDir, 'versions', '1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'versions', '1.0.0', 'VERSION'), '1.0.0\n');
    // From inside an extracted package (not checked).
    const folder = path.join(m.dir, 'cineharbor-1.2.3-darwin-arm64');
    fs.mkdirSync(path.join(folder, 'app'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'VERSION'), `${bad}\n`);
    fs.copyFileSync(m.script, path.join(folder, 'install.sh'));
    let r = m.run({}, { file: path.join(folder, 'install.sh') });
    assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.out}`);
    assert.match(r.out, /names no version/, bad);
    assert.ok(fs.existsSync(path.join(appDir, 'versions', '1.0.0', 'VERSION')), `${JSON.stringify(bad)}: what was installed is still there`);
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl')), 'no service was started');
    // From a package built at home, not checked either.
    const tarFile = path.join(m.dir, 'home-built.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', tarFile, '-C', m.dir, 'cineharbor-1.2.3-darwin-arm64']).status, 0);
    r = m.run({ CINEHARBOR_TARBALL: tarFile, CINEHARBOR_UNSIGNED: '1' });
    assert.equal(r.status, 1, `${JSON.stringify(bad)}: ${r.out}`);
    assert.match(r.out, /names no version/, bad);
    assert.ok(fs.existsSync(path.join(appDir, 'versions', '1.0.0', 'VERSION')), `${JSON.stringify(bad)}: what was installed is still there`);
  }
});

test('a manifest that names no package, or one that is not at an https address, stops the install with a message', () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const good = m.manifest('1.2.3', tar, 'stable/manifest.json');
  m.put('stable/manifest.json', { ...good, 'darwin-arm64': { ...good['darwin-arm64'], url: good['darwin-arm64'].url.replace('https://', 'http://') } });
  let r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /not at an https address: nothing was installed/);
  assert.ok(!r.calls.some((c) => c.startsWith('curl http://updates')), 'nothing was fetched from the plain address');
  nothingInstalled(m, r);
  const { url: _url, ...noUrl } = good['darwin-arm64'];
  m.put('stable/manifest.json', { ...good, 'darwin-arm64': noUrl });
  r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /names no package: nothing was installed/);
  nothingInstalled(m, r);
});

test('every download and the signature check have a time limit', () => {
  const curls = installer.split('\n').filter((l) => /^\s*curl /.test(l));
  assert.ok(curls.length >= 4);
  for (const l of curls) assert.match(l, /--max-time /, l);
  assert.match(installer, /within 120 check_signature/);
  // The signature check that never answers stops the install, and nothing is installed.
  const m = mac();
  m.manifest('1.2.3', m.pack('1.2.3'), 'stable/manifest.json');
  fs.writeFileSync(m.script, fs.readFileSync(m.script, 'utf8').replace('within 120 check_signature', 'within 1 check_signature'));
  fs.writeFileSync(path.join(m.dir, 'bin', 'osascript'), '#!/bin/sh\nsleep 30\necho good\n', { mode: 0o755 });
  const started = Date.now();
  const r = m.run();
  assert.equal(r.status, 1, r.out);
  assert.ok(Date.now() - started < 20_000, 'it did not wait for the check');
  assert.match(r.out, /signature is not right/);
  nothingInstalled(m, r);
});

test('the package given by CINEHARBOR_TARBALL is copied first, and the copy is what is checked and installed', () => {
  // A file swapped in Downloads between the check and the unpacking would be installed unchecked.
  const m = mac();
  const tar = m.pack('1.2.3');
  m.manifest('1.2.3', tar, 'releases/manifest-1.2.3.json');
  const mine = path.join(m.dir, 'cineharbor-1.2.3-darwin-arm64.tar.gz');
  fs.copyFileSync(tar, mine);
  // The fake checksum tool swaps the file the person gave for a changed one, right after the checksum is taken.
  const swapped = m.pack('1.2.3', '-changed');
  fs.writeFileSync(path.join(m.dir, 'bin', 'shasum'), `#!/bin/sh\n/usr/bin/env PATH="${process.env.PATH}" shasum "$@"\nstatus=$?\ncp "${swapped}" "${mine}"\nexit $status\n`, { mode: 0o755 });
  const r = m.run({ CINEHARBOR_TARBALL: mine });
  assert.equal(r.status, 0, r.out);
  const installed = path.join(m.home, 'Library', 'Application Support', 'CineHarbor', 'app', 'current', 'app', 'cineharbor.mjs');
  assert.equal(fs.readFileSync(installed, 'utf8'), '// 1.2.3\n', 'the package that was checked is the one installed');
});

test('a download of the installer cut anywhere runs nothing at all', () => {
  const m = mac();
  m.manifest('1.2.3', m.pack('1.2.3'), 'stable/manifest.json');
  const whole = fs.readFileSync(m.script, 'utf8');
  const lines = whole.split('\n');
  assert.match(lines.filter(Boolean).at(-1), /^main "\$@"$/, 'the last line is the call of the one function');
  for (const part of [0.1, 0.35, 0.5, 0.75, 0.9, 0.99]) {
    const cutAt = Math.floor(lines.length * part);
    const r = m.run({}, { piped: true, text: lines.slice(0, cutAt).join('\n') });
    assert.deepEqual(r.calls, [], `cut at line ${cutAt}: nothing was run`);
    nothingInstalled(m, r);
  }
  // Cut in the middle of the very last line: still nothing ("main" alone would run; `main "$@` does not parse).
  const r = m.run({}, { piped: true, text: whole.trimEnd().slice(0, -1) });
  assert.deepEqual(r.calls, []);
  // And whole, it installs.
  assert.equal(m.run({}, { piped: true }).status, 0);
});

// The macOS job (.github/workflows/menubar.yml) proves the verifier under the real osascript. Its step is run here
// too, with a stand-in for osascript, so that a mistake in the step's own shell is found before a Mac is paid for.
// (The public copy has no workflows: nothing to run there.)
const workflow = path.join(root, '.github', 'workflows', 'menubar.yml');
test("the macOS job's proof of the signature check: good for the right signature, and the job fails when the check says good to a wrong one", { skip: !fs.existsSync(workflow) && 'no workflows in this copy' }, () => {
  const text = fs.readFileSync(workflow, 'utf8');
  assert.match(text, /paths: \['menubar\/\*\*', 'scripts\/install\.sh', /, 'a change to the installer runs the job');
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.includes("- name: The installer's signature check under macOS's own JavaScript"));
  assert.ok(at > 0 && /^\s+run: \|$/.test(lines[at + 1]), 'the step was found');
  const indent = /^\s*/.exec(lines[at + 2])[0].length;
  const body = [];
  for (const l of lines.slice(at + 2)) {
    if (l.trim() && /^\s*/.exec(l)[0].length < indent) break;
    body.push(l.slice(indent));
  }
  const run = (osascript) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verifier-step-'));
    made.push(dir);
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'osascript'), osascript, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'step.sh'), body.join('\n'));
    const r = spawnSync('bash', [path.join(dir, 'step.sh')], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, RUNNER_TEMP: dir } });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  // osascript -l JavaScript <file> <args…>: the file's run(argv), its answer printed, as macOS does.
  const real = `#!/usr/bin/env node\nconst fs = require('fs');\nconst [, , , , file, ...args] = process.argv;\nconsole.log(new Function(fs.readFileSync(file, 'utf8') + '\\nreturn run;')()(args));\n`;
  const r = run(real);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.out.trim().split('\n'), ['good: the right signature', 'bad: a signature with one bit changed', 'bad: another message', 'bad: another key']);
  // A check that says "good" to everything, or nothing at all, fails the job.
  const yes = run('#!/bin/sh\necho good\n');
  assert.equal(yes.status, 1, yes.out);
  assert.match(yes.out, /expected bad for a signature with one bit changed, got: good/);
  const silent = run('#!/bin/sh\nexit 0\n');
  assert.equal(silent.status, 1, silent.out);
  assert.match(silent.out, /expected good for the right signature, got: $/m);
});

test("the public package's installer takes the public packages: its stable channel and its signed manifests are under public/", () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  // As build-release.sh writes it in the public package.
  const own = path.join(m.dir, 'install-public.sh');
  const testKeyed = fs.readFileSync(path.join(m.dir, 'install.sh'), 'utf8');
  fs.writeFileSync(own, testKeyed.replace(/^PACKAGES_ROOT=""$/m, 'PACKAGES_ROOT="public/"'), { mode: 0o755 });
  assert.notEqual(fs.readFileSync(own, 'utf8'), testKeyed, 'the line build-release.sh changes is there');
  m.manifest('1.2.3', tar, 'public/stable/manifest.json');
  const r = m.run({}, { file: own });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.calls.includes(`curl ${HOST}/public/stable/manifest.json`), r.calls.join('\n'));
  assert.equal(m.installed(), '1.2.3');
});

test('the build writes the public root into the installer of a tree with no private site, and only there', () => {
  const build = fs.readFileSync(path.join(root, 'scripts', 'build-release.sh'), 'utf8');
  assert.match(build, /compgen -G "\$ROOT\/core\/src\/sites\/\*\/"/);
  assert.match(build, /s\|\^PACKAGES_ROOT=""\$\|PACKAGES_ROOT="public\/"\|/);
  assert.match(installer, /^PACKAGES_ROOT=""$/m);
});

test("the public installer refuses a Mac that takes the owner's packages, before anything is downloaded; the owner's installer goes on", () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const testKeyed = fs.readFileSync(path.join(m.dir, 'install.sh'), 'utf8');
  const own = path.join(m.dir, 'install-public.sh');
  fs.writeFileSync(own, testKeyed.replace(/^PACKAGES_ROOT=""$/m, 'PACKAGES_ROOT="public/"'), { mode: 0o755 });
  const data = path.join(m.home, 'Library', 'Application Support', 'CineHarbor', 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'private-packages'), 'x\n');
  m.manifest('1.2.3', tar, 'public/stable/manifest.json');
  const r = m.run({}, { file: own });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /private package/);
  assert.ok(!r.calls.some((c) => c.startsWith('curl')), r.calls.join('\n'));
  nothingInstalled(m, r);
  m.manifest('1.2.3', tar, 'stable/manifest.json');
  const ownerRun = m.run();
  assert.equal(ownerRun.status, 0, ownerRun.out);
  assert.equal(m.installed(), '1.2.3');
});

test("the owner's package carries its root for Core and for its installer, and only one of its own shape", () => {
  const build = fs.readFileSync(path.join(root, 'scripts', 'build-release.sh'), 'utf8');
  assert.match(build, /\[\[ "\$PRIVATE_ROOT" =~ \^p-\[0-9a-f\]\{32\}\/\$ \]\]/);
  assert.match(build, /> "\$STAGE\/PACKAGES_ROOT"/);
  assert.match(build, /export CINEHARBOR_PACKAGES_ROOT="\$\(cat "\$HERE\/PACKAGES_ROOT"/);
});

test("the owner's installer, built with its root, takes the channel under that root", () => {
  const m = mac();
  const tar = m.pack('1.2.3');
  const rootName = `p-${'0f'.repeat(16)}/`;
  const own = path.join(m.dir, 'install-owner.sh');
  fs.writeFileSync(own, fs.readFileSync(path.join(m.dir, 'install.sh'), 'utf8').replace(/^PACKAGES_ROOT=""$/m, `PACKAGES_ROOT="${rootName}"`), { mode: 0o755 });
  m.manifest('1.2.3', tar, `${rootName}stable/manifest.json`);
  const r = m.run({}, { file: own });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.calls.includes(`curl ${HOST}/${rootName}stable/manifest.json`), r.calls.join('\n'));
});
