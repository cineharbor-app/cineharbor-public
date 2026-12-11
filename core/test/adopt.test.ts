import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptIncomplete } from '../src/engines/stalled.ts';

test('adoptIncomplete renames name.mkv.!qB to name.mkv, never overwriting', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-'));
  const dl = path.join(root, '.downloads');
  fs.mkdirSync(dl);
  fs.writeFileSync(path.join(dl, 'Movie.mkv.!qB'), 'data');
  fs.writeFileSync(path.join(dl, 'Other.mkv'), 'keep');
  fs.writeFileSync(path.join(dl, 'Other.mkv.!qB'), 'x');
  const stack = { engines: () => ({ qbit: { files: async (h: string) => [{ name: h === 'a' ? 'Movie.mkv' : 'Other.mkv' }] } }) } as never;
  const t = (hash: string) => ({ hash, name: hash, state: 'stoppedUP', progress: 1, time_active: 0, last_activity: 0, added_on: 0, num_complete: 0, num_seeds: 0, save_path: '/data/.downloads' });
  assert.equal(await adoptIncomplete(stack, t('a'), root, true), 1);
  assert.ok(fs.existsSync(path.join(dl, 'Movie.mkv.!qB')));
  assert.equal(await adoptIncomplete(stack, t('a'), root), 1);
  assert.equal(fs.readFileSync(path.join(dl, 'Movie.mkv'), 'utf8'), 'data');
  assert.equal(await adoptIncomplete(stack, t('b'), root), 0);
  assert.equal(fs.readFileSync(path.join(dl, 'Other.mkv'), 'utf8'), 'keep');
});
