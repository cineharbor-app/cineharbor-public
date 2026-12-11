import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { appRoutes } from '../src/routes/app.ts';

test('app sign-in hand-off: the browser sign-in goes back to the app; nothing without one', async () => {
  const app = Fastify();
  await appRoutes(app, { secrets: { get: () => ({}) } as never, state: { get: () => null, set: () => {} } as never });
  const a = await app.inject({ url: '/app-login', headers: { cookie: 'x=1; CF_Authorization=eyJhbGciOiJSUzI1NiJ9.abc.def_ghi-123' } });
  assert.equal(a.statusCode, 200);
  assert.equal(a.headers['cache-control'], 'no-store');
  assert.match(a.body, /intent:\/\/auth\?t=eyJhbGciOiJSUzI1NiJ9\.abc\.def_ghi-123#Intent;scheme=cineharbor;package=app\.cineharbor\.android;end/);
  const b = await app.inject({ url: '/app-login' });
  assert.doesNotMatch(b.body, /intent:/);
  const c = await app.inject({ url: '/app-login', headers: { cookie: 'CF_Authorization="><script>x' } });
  assert.doesNotMatch(c.body, /intent:|<script>x/);
});
