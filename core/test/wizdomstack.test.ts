import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wizdom-')) + '/data';

// The engines' manager asks for the subtitle engine's restart (its new name on Wizdom) only when nothing holds the
// engines and nobody watches; otherwise the restart is owed, and the self-heal round makes it later.

const TEXT = "    def initialize(self):\n        self.session.headers['User-Agent'] = 'Subliminal/{}'.format(__short_version__)\n";
function tarOf(text: string): string {
  const head = Buffer.alloc(512);
  head.write(text.length.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  head.write('0', 156, 'latin1');
  head.write('ustar', 257, 'latin1');
  return head.toString('latin1') + text + '\0'.repeat((512 - (text.length % 512)) % 512) + '\0'.repeat(1024);
}

async function make() {
  const { StackManager } = await import('../src/stack/manager.ts');
  const sm = new StackManager({ get: () => ({}) } as never, { get: () => ({}) } as never) as unknown as Record<string, any>;
  sm.setHolds([]);
  sm.phase = 'ready';
  const mem = new Map<string, unknown>();
  sm.state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let file = TEXT;
  let restarts = 0;
  let started = 1000;
  sm.dockerCmd = async (args: string[]) => {
    if (args[0] === 'inspect') return 'c1\n';
    if (args[0] === 'cp' && args[1].includes(':')) return tarOf(file);
    if (args[0] === 'cp') file = fs.readFileSync(args[1], 'utf8');
    return '';
  };
  sm.bazarr = () => ({
    status: async () => ({ data: { start_time: started } }),
    post: async () => {
      restarts++;
      started = Date.now() / 1000 + 1;
    },
  });
  return { sm, mem, restarts: () => restarts, file: () => file };
}

test('somebody watching: the name is written, the engine restart waits, and the self-heal round makes it once nobody watches', async () => {
  const { sm, mem, restarts, file } = await make();
  mem.set('viewing.state', { on: true });
  await sm.wizdomName();
  assert.match(file(), /'User-Agent'\] = 'Bazarr'/);
  assert.equal(restarts(), 0);
  assert.equal(sm.wizdomRestartOwed(), true);
  mem.set('viewing.state', { on: false });
  await sm.wizdomName(true);
  assert.equal(restarts(), 1);
  assert.equal(sm.wizdomRestartOwed(), false);
});

test('engines held: no restart of the subtitle engine; a library copy that stopped it: none either', async () => {
  const { sm, mem, restarts } = await make();
  sm.setHolds(['library copy']);
  await sm.wizdomName();
  assert.equal(restarts(), 0);
  assert.match((mem.get('subtitles.wizdomName') as { why: string }).why, /held/);
  sm.setHolds([]);
  mem.set('migrate.bazarrStopped', true);
  await sm.wizdomName(true);
  assert.equal(restarts(), 0);
  assert.match((mem.get('subtitles.wizdomName') as { why: string }).why, /library copy/);
});

test('two looks at once share one run', async () => {
  const { sm } = await make();
  const a = sm.wizdomName();
  assert.equal(sm.wizdomName(), a);
  await a;
});
