import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// What the engines' manager remembers of docker's last answer, for "the engines' host does not answer"
// (system/hostsilent.ts). A stand-in docker: it fails while the file `down` is beside it, and answers otherwise.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dockersaid-'));
const down = path.join(tmp, 'down');
fs.writeFileSync(path.join(tmp, 'docker'), `#!/bin/sh\n[ -e "${down}" ] && exit 1\necho ok\n`, { mode: 0o755 });
process.env.CINEHARBOR_DOCKER_BIN = path.join(tmp, 'docker');
process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-dockersaid-data-'));

type SM = {
  status: () => Promise<{ dockerRunning: boolean }>;
  dockerAnswers: () => { at: number; quietSince: number | null } | null;
  lookAtDocker: () => void;
  meantToRun: () => boolean;
  dockerView: unknown;
  phase: string;
  stopping: number;
  holds: () => string[];
  setHolds: (h: string[]) => void;
};
async function make() {
  const { StackManager } = await import('../src/stack/manager.ts');
  return new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as SM;
}

test('what docker last said is remembered with its time: a docker that fails keeps when its silence began, an answer ends it', async () => {
  const sm = await make();
  assert.equal(sm.dockerAnswers(), null, 'nobody asked yet');
  const t0 = Date.now();
  assert.equal((await sm.status()).dockerRunning, true);
  const first = sm.dockerAnswers()!;
  assert.equal(first.quietSince, null);
  assert.ok(first.at >= t0 && first.at <= Date.now());

  fs.writeFileSync(down, '');
  sm.dockerView = null;
  assert.equal((await sm.status()).dockerRunning, false);
  const quiet = sm.dockerAnswers()!;
  assert.ok(quiet.quietSince != null && quiet.quietSince >= first.at);
  await new Promise((r) => setTimeout(r, 15));
  sm.dockerView = null;
  await sm.status();
  assert.equal(sm.dockerAnswers()!.quietSince, quiet.quietSince, 'the silence began at its first failure');
  assert.ok(sm.dockerAnswers()!.at > quiet.at, 'and the answer is as fresh as the last question');

  fs.rmSync(down);
  sm.dockerView = null;
  await sm.status();
  assert.equal(sm.dockerAnswers()!.quietSince, null);
});

test('a look at docker for the fact goes through the shared view: readers at the same moment are one question', async () => {
  const sm = await make();
  sm.lookAtDocker();
  const view = sm.dockerView;
  assert.ok(view, 'the look asked');
  sm.lookAtDocker();
  void sm.status();
  assert.equal(sm.dockerView, view, 'the same question');
  await sm.status();
  assert.equal(sm.dockerAnswers()!.quietSince, null);
});

test('the engines are meant to run only while they are ready or starting, not held, and not being stopped', async () => {
  const sm = await make();
  assert.equal(sm.meantToRun(), false, 'idle: nobody started them');
  for (const phase of ['ready', 'starting_docker', 'pulling', 'starting', 'configuring']) {
    sm.phase = phase;
    assert.equal(sm.meantToRun(), true, phase);
  }
  for (const phase of ['idle', 'error', 'installing_docker', 'waiting_for_orbstack']) {
    sm.phase = phase;
    assert.equal(sm.meantToRun(), false, phase);
  }
  sm.phase = 'ready';
  sm.stopping = 1;
  assert.equal(sm.meantToRun(), false, 'being stopped');
  sm.stopping = 0;
  sm.setHolds(['stop_everything']);
  assert.equal(sm.meantToRun(), false, 'held');
  sm.setHolds([]);
  assert.equal(sm.meantToRun(), true);
});
