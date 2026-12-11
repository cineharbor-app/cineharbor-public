import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { PREPARE_KEY } from '../src/system/movemac.ts';

test('the move card reads idle at first, and Prepare is refused before the setup is done', async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  const r = (await app.inject('/api/move-mac')).json() as { prepare: { phase: string }; after: unknown };
  assert.equal(r.prepare.phase, 'idle');
  assert.equal(r.after, null);
  const start = await app.inject({ method: 'POST', url: '/api/move-mac/start' });
  assert.equal(start.statusCode, 409);
  assert.equal(start.json().error, 'setup_not_complete');
  await app.close();
  db.close();
});

test("Home's Resume is refused while the move holds its own pause", async () => {
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  const st = new StateStore(db);
  st.set('downloads.paused', { at: 'P1', hashes: [] });
  st.set(PREPARE_KEY, { phase: 'backup', pausedAt: 'P1' });
  const r = await app.inject({ method: 'POST', url: '/api/downloads/paused', payload: { paused: false } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'paused_by_move');
  await app.close();
  db.close();
});
