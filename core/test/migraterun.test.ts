import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rsync-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
// A stand-in rsync: runs 1.5 s, then exits 0.
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'rsync'), '#!/bin/sh\nsleep 1.5\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

test('the copy outlives CineHarbor: a new instance picks up the running rsync and gets its exit code', async () => {
  const { LibraryMigration } = await import('../src/system/migrate.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  state.set('migrate', { phase: 'copying', source: '/src', target: '/dst' });
  type M = { rsync: (d: boolean) => Promise<{ code: number | null }>; waitRsync: (pid: number) => Promise<{ code: number | null }> };
  const a = new LibraryMigration(state as never, {} as never, {} as never, () => null, () => {}) as unknown as M;
  void a.rsync(false); // started by the old CineHarbor…
  await new Promise((r) => setTimeout(r, 200));
  const pid = (state.get('migrate') as { pid: number }).pid;
  assert.ok(pid);
  // …which "restarts": a new instance waits for the same rsync instead of killing it.
  const b = new LibraryMigration(state as never, {} as never, {} as never, () => null, () => {}) as unknown as M;
  const res = await b.waitRsync(pid);
  assert.equal(res.code, 0);
});
