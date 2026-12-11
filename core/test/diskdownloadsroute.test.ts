import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { diskDownloadsRoutes } from '../src/routes/diskdownloads.ts';

test("stopping a disk's downloads drains it and answers at once, saying its downloads keep sharing until they are done", async () => {
  const drained: string[] = [];
  const disks = [{ slug: 'birch', downloads: 'on' }, { slug: 'elm', downloads: 'off' }];
  let finish: () => void = () => {};
  const app = Fastify();
  await app.register(diskDownloadsRoutes, {
    disks: () => disks as never,
    // The parking reaches the engines at their next set-up, which takes minutes: the answer does not wait for it.
    drain: (slug) => {
      drained.push(slug);
      return new Promise<void>((r) => (finish = r));
    },
  });
  const res = await app.inject({ method: 'POST', url: '/api/disks/birch/downloads/stop' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().downloads, 'draining');
  assert.match(res.json().note, /keeps sharing from this disk until they are done/);
  assert.deepEqual(drained, ['birch']);
  finish();
  assert.equal((await app.inject({ method: 'POST', url: '/api/disks/elm/downloads/stop' })).json().error, 'downloads_off');
  assert.equal((await app.inject({ method: 'POST', url: '/api/disks/nope/downloads/stop' })).statusCode, 404);
  await app.close();
});
