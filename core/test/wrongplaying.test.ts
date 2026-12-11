// The Suspicious matches card's "wrong match" through the whole server: the server hands it the look at what plays
// (the plain removal's own), so a file is not taken from under a TV that plays its title. The engines answer
// through a stand-in for the network; what plays is a stand-in; the titles are made up.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-wrongplaying-'));
process.env.CINEHARBOR_DATA_DIR = path.join(tmp, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR, { recursive: true });
const { buildServer } = await import('../src/server.ts');
const { openDb } = await import('../src/db.ts');
const { whatPlays } = await import('../src/routes/library.ts');

test("through the whole server, a wrong match is refused while its film plays on a TV, with the TV's name: the file stays and the engine is asked to remove nothing", async () => {
  const lib = path.join(tmp, 'Main', 'CineHarbor');
  const file = path.join(lib, 'Movies', 'Tin Kite (1995)', 'Tin Kite (1995).mkv');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(1000));
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO organize_items (kind, path, size, title, year, episode, tmdb_id, tvdb_id, action, reason, selected, status) VALUES ('movie', ?, 1000, 'Tin Kite', 1995, NULL, 5, 1, 'import', 'meets_rules', 1, 'done')`,
  ).run(path.join(tmp, 'Main', 'Old', 'x', 'Tin.Kite.mkv'));
  const id = (db.prepare(`SELECT id FROM organize_items`).get() as { id: number }).id;
  // The film engine: the film with the file Organize imported, an empty queue, and every request written down.
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    asked.push(`${init?.method ?? 'GET'} ${u.replace(/^https?:\/\/[^/]+/, '')}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (/\/api\/v3\/movie$/.test(u)) return json([{ id: 9, tmdbId: 5, monitored: false, movieFile: { path: '/data/Movies/Tin Kite (1995)/Tin Kite (1995).mkv', size: 1000 } }]);
    if (/\/api\/v3\/queue/.test(u)) return json({ records: [] });
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const from = whatPlays.from;
  let looks = 0;
  whatPlays.from = () => ({ now: async () => (looks++, [{ player: 'P-DEN', name: 'Den TV', ratingKey: '8801', page: { kind: 'movie', id: 9 } }]), stop: async () => {} });
  const { app, settings } = await buildServer(db, { logger: false });
  try {
    settings.update({ libraryRoot: lib } as never);
    const res = await app.inject({ method: 'POST', url: '/api/organize/suspicious/wrong', payload: { id, action: 'delete' } });
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error: 'playing', tv: 'Den TV', player: 'P-DEN' });
    assert.equal(looks, 1);
    assert.ok(fs.existsSync(file), 'the file was taken from under the TV');
    assert.deepEqual(asked.filter((a) => a.startsWith('DELETE')), []);
    assert.equal((db.prepare(`SELECT status FROM organize_items WHERE id = ?`).get(id) as { status: string }).status, 'done');
  } finally {
    whatPlays.from = from;
    globalThis.fetch = realFetch;
    await app.close();
  }
});
