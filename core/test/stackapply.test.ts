import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { stackRoutes } from '../src/routes/stack.ts';
import { openDb } from '../src/db.ts';
import { SettingsStore } from '../src/settings.ts';

async function setup(holds: string[]) {
  const calls: string[] = [];
  // (The status route lays Core's own live part over the containers seen: `statusOver`, as StackManager.status does.)
  const stack = { apply: () => calls.push('apply'), holds: () => holds, status: async () => ({ phase: 'idle', dockerRunning: true, containers: [] }), statusOver: (v: object) => ({ phase: 'idle', ...v }) };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: new SettingsStore(openDb(':memory:')) });
  return { app, calls };
}

test('"apply" says when the engines are held, so the page does not claim it was applied', async () => {
  const { app, calls } = await setup(['stop_everything']);
  const res = await app.inject({ method: 'POST', url: '/api/stack/apply' });
  assert.deepEqual(res.json(), { ok: true, held: ['stop_everything'] });
  assert.deepEqual(calls, ['apply']);
  const status = await app.inject({ method: 'GET', url: '/api/stack/status' });
  assert.deepEqual(status.json().holds, ['stop_everything']);
  await app.close();
});

test('"apply" with nothing held answers with an empty list', async () => {
  const { app } = await setup([]);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/stack/apply' })).json(), { ok: true, held: [] });
  await app.close();
});

test('only the owner\'s own tap marks a start as "may make every engine again": the setup\'s own start, and a request that does not say, do not', async () => {
  const asked: unknown[] = [];
  const stack = { apply: (o: unknown) => asked.push(o), holds: () => [], status: async () => ({ phase: 'idle' }) };
  const app = Fastify();
  await app.register(stackRoutes, { stack: stack as never, secrets: {} as never, settings: new SettingsStore(openDb(':memory:')) });
  await app.inject({ method: 'POST', url: '/api/stack/apply' });
  await app.inject({ method: 'POST', url: '/api/stack/apply', payload: { button: false } });
  await app.inject({ method: 'POST', url: '/api/stack/apply', payload: { button: 'yes' } });
  await app.inject({ method: 'POST', url: '/api/stack/apply', payload: { button: true } });
  assert.deepEqual(asked, [{ recreateAll: false }, { recreateAll: false }, { recreateAll: false }, { recreateAll: true }]);
  await app.close();
});
