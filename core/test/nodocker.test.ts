import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test("a test that builds the server, the engines' manager or the report never starts the machine's own docker: it names a stand-in, before anything of src loads", () => {
  // Why: the machine's docker is not the app's. On a build machine its first start once took more than five
  // seconds and failed a release; on a machine that runs engines of its own it reads their real logs.
  const dir = import.meta.dirname;
  const wrong: string[] = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.ts'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    // The three ways a test gets a real server, manager or report; and the docker module itself.
    if (!/buildServer\(|new StackManager\(|buildDiagnostics\(|\.\.\/src\/stack\/docker\.ts/.test(text)) continue;
    // Its own stand-in (a docker that does something), set by the file itself.
    if (text.includes('process.env.CINEHARBOR_DOCKER_BIN =')) continue;
    const standIn = text.search(/^import ['"]\.\/nodocker\.ts['"];?$/m);
    // The first import of anything of src that is not inside a function: also one written over several lines.
    const src = text.search(/^import\b[^;]*?['"]\.\.\/src\//m);
    if (standIn < 0) wrong.push(`${f}: no stand-in for docker`);
    else if (src >= 0 && src < standIn) wrong.push(`${f}: src is imported before the stand-in`);
  }
  assert.deepEqual(wrong, []);
});

test('the stand-in is the docker the app finds, and it says "not running"', async () => {
  const { findDocker, dockerReady } = await import('../src/stack/docker.ts');
  assert.equal(findDocker(), process.env.CINEHARBOR_DOCKER_BIN);
  assert.match(fs.readFileSync(findDocker()!, 'utf8'), /^#!\/bin\/sh\nexit 1\n$/);
  assert.equal(await dockerReady(), false);
});

test("a test that builds the server writes nothing into the owner's own data folder: the stand-in names a fresh one when the test did not", async () => {
  // Why: the server keeps the pages' answers on disk (engines/keptdisk.ts), and a test that did not name a data folder
  // wrote them into the machine's real CineHarbor folder.
  const os = await import('node:os');
  const { DATA_DIR } = await import('../src/config.ts');
  assert.notEqual(DATA_DIR, path.join(os.homedir(), 'Library', 'Application Support', 'CineHarbor', 'data'));
  assert.ok(DATA_DIR.startsWith(fs.realpathSync(os.tmpdir())) || DATA_DIR.startsWith(os.tmpdir()), DATA_DIR);
});
