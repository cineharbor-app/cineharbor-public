import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

type Section = { key: string; title: string; type: string; agent: string; scanner: string; language: string; Location: { path: string }[] };

/** Minimal fake Plex Media Server: list / create / update folders / delete libraries. */
function fakePlex(initial: Section[]) {
  const sections = [...initial];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const m = u.pathname.match(/^\/library\/sections\/(\d+)$/);
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/library/sections' && req.method === 'POST') {
      sections.push({ key: String(100 + sections.length), title: u.searchParams.get('name')!, type: u.searchParams.get('type')!, agent: '', scanner: '', language: 'en-US', Location: [{ path: u.searchParams.get('location')! }] });
    } else if (m && req.method === 'PUT') {
      const s = sections.find((x) => x.key === m[1])!;
      s.Location = u.searchParams.getAll('location').map((path) => ({ path }));
    } else if (m && req.method === 'DELETE') {
      sections.splice(sections.findIndex((x) => x.key === m[1]), 1);
    }
    res.end(JSON.stringify({ MediaContainer: { friendlyName: 'Mac', version: '1.41', Directory: sections } }));
  });
  return { server, sections };
}

test('CineHarbor folders are added to the existing Plex libraries; old separate ones are merged away', async () => {
  const { server, sections } = fakePlex([
    { key: '1', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', language: 'en-US', Location: [{ path: '/Volumes/Media/Films' }] },
    { key: '2', title: 'TV Shows · CineHarbor', type: 'show', agent: 'tv.plex.agents.series', scanner: 'Plex TV Series', language: 'en-US', Location: [{ path: '/Volumes/Media/CineHarbor/TV' }] },
    { key: '3', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', scanner: 'Plex TV Series', language: 'en-US', Location: [{ path: '/Volumes/Media/Series' }, { path: '/Volumes/Old/Series' }] },
  ]);
  await new Promise<void>((r) => server.listen(0, r));
  process.env.CINEHARBOR_PLEX_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const db = openDb(':memory:');
  const { app, settings, secrets } = await buildServer(db, { logger: false });
  settings.update({ libraryRoot: '/Volumes/Media/CineHarbor' });
  secrets.set({ plexToken: 't', plexClientId: 'c' });

  const res = await app.inject({ method: 'POST', url: '/api/plex/libraries' });
  assert.equal(res.statusCode, 200, res.body);

  const movies = sections.find((s) => s.key === '1')!;
  assert.deepEqual(movies.Location.map((l) => l.path), ['/Volumes/Media/Films', '/Volumes/Media/CineHarbor/Movies'], 'existing folder kept, ours added');
  const tv = sections.find((s) => s.key === '3')!;
  assert.deepEqual(tv.Location.map((l) => l.path), ['/Volumes/Media/Series', '/Volumes/Old/Series', '/Volumes/Media/CineHarbor/TV']);
  assert.equal(sections.some((s) => s.title.endsWith('· CineHarbor')), false, 'separate CineHarbor library removed');

  // Idempotent.
  await app.inject({ method: 'POST', url: '/api/plex/libraries' });
  assert.equal(movies.Location.length, 2);
  assert.equal(sections.length, 2);
  await app.close();
  server.close();
});

test('itemGuids reads new and legacy Plex agent ids', async () => {
  const { itemGuids } = await import('../src/plex/plex.ts');
  assert.deepEqual(itemGuids({ title: 'x', Guid: [{ id: 'imdb://tt1' }, { id: 'tvdb://2' }] }), ['imdb://tt1', 'tvdb://2']);
  assert.deepEqual(itemGuids({ title: 'x', guid: 'com.plexapp.agents.thetvdb://426606?lang=en' }), ['tvdb://426606']);
  assert.deepEqual(itemGuids({ title: 'x', guid: 'com.plexapp.agents.imdb://tt0111161?lang=en' }), ['imdb://tt0111161']);
  assert.deepEqual(itemGuids({ title: 'x', guid: 'com.plexapp.agents.themoviedb://550?lang=en' }), ['tmdb://550']);
});

test('ignoreInParent writes .plexignore lines once, and kindOfFolder tells TV from movies', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ignoreInParent, kindOfFolder, ancestorsOnly } = await import('../src/plex/plex.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-'));
  const tv = path.join(dir, 'CineHarbor', 'TV');
  assert.equal(ignoreInParent(dir, tv), true);
  assert.equal(ignoreInParent(dir, tv), false);
  assert.match(fs.readFileSync(path.join(dir, '.plexignore'), 'utf8'), /CineHarbor\/TV\/\*\n/);
  assert.equal(kindOfFolder(path.join(dir, 'CineHarbor', 'TV', 'Show', 'Season 01'), path.join(dir, 'CineHarbor')), 'show');
  assert.equal(kindOfFolder(path.join(dir, 'CineHarbor', 'Movies', 'X (2020)'), path.join(dir, 'CineHarbor')), 'movie');
  assert.deepEqual(ancestorsOnly([dir, tv, '/elsewhere'], tv), [dir]);
});
