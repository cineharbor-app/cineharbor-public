import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A stand-in docker that never returns for "stop" and answers at once for anything else.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-docker-'));
const bin = path.join(tmp, 'docker');
fs.writeFileSync(bin, '#!/bin/sh\ncase "$*" in *stop*) sleep 30;; *) echo ok;; esac\n', { mode: 0o755 });
process.env.CINEHARBOR_DOCKER_BIN = bin;

test('a docker command that never returns is given up after its time limit (it used to keep every later stop and start waiting)', async () => {
  const { docker, dockerLimitMs } = await import('../src/stack/docker.ts');
  assert.equal((await docker(['info'])).trim(), 'ok');
  const started = Date.now();
  await assert.rejects(() => docker(['compose', '-f', '/x/compose.json', 'stop'], undefined, 150), /timed out/);
  assert.ok(Date.now() - started < 5000, 'not after the 30 seconds the command would have taken');
  // The message counts as "worth trying again" for the engines' start.
  const { transientEngineError } = await import('../src/stack/manager.ts');
  assert.ok(transientEngineError(new Error('docker compose -f stop timed out after 5 minutes')));
  // Downloading images and starting the engines get much longer than the rest.
  assert.ok(dockerLimitMs(['compose', '-f', 'x', 'pull', '--quiet']) > dockerLimitMs(['compose', '-f', 'x', 'up', '-d']));
  assert.ok(dockerLimitMs(['compose', '-f', 'x', 'up', '-d']) > dockerLimitMs(['compose', '-f', 'x', 'stop']));
});

test('engines that keep failing are reported although each new try shows "starting" in between; stopped on purpose is not a problem', async () => {
  const { alertStep } = await import('../src/system/health.ts');
  const min = 60_000;
  // error at 0, "starting" (a retry) at 5 min, error again at 10 and 16 min: reported at 16 (15 minutes of trouble).
  let s = alertStep('error', undefined, false, 0, 15);
  assert.deepEqual(s, { since: 0, alerted: false });
  s = alertStep('info', s.since, s.alerted, 5 * min, 15);
  assert.deepEqual(s, { since: 0, alerted: false }, 'a try in between does not start the count again');
  s = alertStep('error', s.since, s.alerted, 10 * min, 15);
  assert.equal(s.send, undefined);
  s = alertStep('error', s.since, s.alerted, 16 * min, 15);
  assert.deepEqual(s, { since: 0, alerted: true, send: 'bad' });
  s = alertStep('error', s.since, s.alerted, 30 * min, 15);
  assert.equal(s.send, undefined, 'told once');
  // Back to normal: told, and the count is gone.
  s = alertStep('ok', s.since, s.alerted, 40 * min, 15);
  assert.deepEqual(s, { alerted: false, send: 'ok' });
  // "Starting" alone (after an update) never becomes an alert.
  assert.deepEqual(alertStep('info', undefined, false, 0, 15), { since: undefined, alerted: false });
});
