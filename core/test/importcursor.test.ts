import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ImportWatcher } from '../src/notify/imports.ts';

test('import watcher: on a new install (empty history) the first real import is not swallowed', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const w = new ImportWatcher({} as never, {} as never, state as never) as unknown as { newImports: (c: unknown, k: string, e: string) => Promise<{ id: number }[]> };
  let records: { id: number; eventType: string }[] = [];
  const c = { get: async () => ({ records }) };
  assert.deepEqual(await w.newImports(c, 'imports.lastRadarr', ''), []); // first look: nothing yet
  records = [{ id: 1, eventType: 'downloadFolderImported' }];
  assert.deepEqual((await w.newImports(c, 'imports.lastRadarr', '')).map((r) => r.id), [1]);
});
