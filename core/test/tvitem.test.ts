import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-tvitem-'));
const { tvRoutes } = await import('../src/routes/tv.ts');

/** The "Watch on TV" page with Plex answering `plex` (a status and body) or not answering at all (null). */
async function item(plex: { status: number; body: unknown } | null, token = 't') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    if (!plex) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    return new Response(JSON.stringify(plex.body), { status: plex.status });
  }) as typeof fetch;
  const app = Fastify();
  await tvRoutes(app, { secrets: { get: () => ({ plexToken: token || undefined }) } as never, state: { get: () => null, set() {} } as never });
  try {
    const r = await app.inject({ method: 'GET', url: '/api/tvs/item/4711' });
    return { status: r.statusCode, body: r.json() as Record<string, unknown> };
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
}

test('Watch on TV: only Plex itself saying "no such item" reads as gone; Plex not answering for a moment does not', async () => {
  assert.deepEqual(await item({ status: 404, body: {} }), { status: 404, body: { error: 'not_in_plex' } });
  assert.deepEqual(await item({ status: 200, body: { MediaContainer: {} } }), { status: 404, body: { error: 'not_in_plex' } });
  // Plex restarting, updating or the Mac busy: the page keeps the TV buttons and asks again.
  assert.deepEqual(await item(null), { status: 502, body: { error: 'plex_unreachable' } });
  assert.deepEqual(await item({ status: 503, body: {} }), { status: 502, body: { error: 'plex_unreachable' } });
  assert.deepEqual(await item(null, ''), { status: 400, body: { error: 'plex_not_connected' } });
  const ok = await item({ status: 200, body: { MediaContainer: { Metadata: [{ type: 'episode', grandparentTitle: 'Fauda', title: 'Ep', parentIndex: 4, index: 3, year: 2022 }] } } });
  assert.deepEqual(ok, { status: 200, body: { title: 'Fauda', year: 2022, episode: 'S04E03 · Ep' } });
});
