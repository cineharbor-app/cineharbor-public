import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';

// Each docker command runs in a process group of its own (so that its limit ends its children too, stack/docker.ts).
// Under launchd the docker program used to end with Core, in Core's own group; in a group of its own it would
// outlive Core: a `compose up` cut by an update would go on beside the new Core's own start (rule 4 across a restart).
// So Core ends every docker command still running when it exits.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dockerexit-'));
// A stand-in docker whose work runs in a child of it, as `docker compose` does: `sleep 48.5` never ends here.
fs.writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\nsleep 48.5\necho ok\n', { mode: 0o755 });
const left = () => Number(execSync("pgrep -fc 'slee[p] 48.5' || true").toString().trim());
const clear = () => execSync("pkill -f 'slee[p] 48.5' || true");

async function core(how: 'exit' | 'term'): Promise<number> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(import.meta.dirname, 'dockerexit.child.ts'), how], {
    cwd: path.join(import.meta.dirname, '..'),
    env: { ...process.env, CINEHARBOR_DOCKER_BIN: path.join(tmp, 'docker'), CINEHARBOR_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dockerexit-data-')) },
    stdio: 'ignore',
  });
  const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const code = await new Promise<number>((r) => child.on('exit', (c) => r(c ?? -1)));
  clearTimeout(killer);
  return code;
}

test('a docker command still running when Core exits does not outlive it', async () => {
  clear();
  try {
    assert.equal(await core('exit'), 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(left(), 0, 'a docker command outlived Core');
  } finally {
    clear();
  }
});

test("Core asked to stop (SIGTERM) ends through its exit, also when a step of its shutdown never ends, and leaves no docker command running", async () => {
  clear();
  try {
    const t = Date.now();
    assert.equal(await core('term'), 0);
    assert.ok(Date.now() - t < 10_000, 'the shutdown waited on its stuck step');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(left(), 0, 'a docker command outlived Core');
  } finally {
    clear();
  }
});
