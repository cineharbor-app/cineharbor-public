import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Section = { key: string; title: string; type: string; agent: string; scanner: string; language: string; Location: { path: string }[] };

/** Minimal fake Plex Media Server: list / create / update folders / delete libraries; records every change. */
function fakePlex() {
  const sections: Section[] = [];
  const changes: string[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const m = u.pathname.match(/^\/library\/sections\/(\d+)$/);
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/library/sections' && req.method === 'POST') {
      changes.push(`create ${u.searchParams.get('name')}`);
      sections.push({ key: String(100 + sections.length), title: u.searchParams.get('name')!, type: u.searchParams.get('type')!, agent: '', scanner: '', language: 'en-US', Location: [{ path: u.searchParams.get('location')! }] });
    } else if (m && req.method === 'PUT') {
      changes.push(`put ${m[1]}`);
      const s = sections.find((x) => x.key === m[1])!;
      s.Location = u.searchParams.getAll('location').map((path) => ({ path }));
    } else if (m && req.method === 'DELETE') {
      changes.push(`delete ${m[1]}`);
      sections.splice(sections.findIndex((x) => x.key === m[1]), 1);
    }
    res.end(JSON.stringify({ MediaContainer: { friendlyName: 'Mac', version: '1.41', Directory: sections } }));
  });
  return { server, sections, changes };
}

// Core reads the Plex address once, when its modules load: one fake Plex serves every test of this file.
const plex = fakePlex();
const listening = new Promise<void>((r) => plex.server.listen(0, '127.0.0.1', r));
test.after(() => {
  plex.server.closeAllConnections();
  plex.server.close();
});

const location = (key: string) => plex.sections.find((s) => s.key === key)!.Location.map((l) => l.path);

/** Plex holds `initial`; Core with `libraryDisks` extra disks runs "add folders"; returns what Plex was asked to change. */
async function addFolders(initial: Section[], libraryDisks: { slug: string; name: string; root: string }[] = []) {
  await listening;
  plex.sections.splice(0, plex.sections.length, ...initial);
  plex.changes.length = 0;
  process.env.CINEHARBOR_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'plexlib-'));
  process.env.CINEHARBOR_PLEX_URL = `http://127.0.0.1:${(plex.server.address() as { port: number }).port}`;
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const { app, settings, secrets } = await buildServer(openDb(':memory:'), { logger: false });
  try {
    settings.update({ libraryRoot: '/Volumes/Media/CineHarbor', libraryDisks });
    secrets.set({ plexToken: 't', plexClientId: 'c' });
    const res = await app.inject({ method: 'POST', url: '/api/plex/libraries' });
    assert.equal(res.statusCode, 200, res.body);
    return plex.changes;
  } finally {
    await app.close();
  }
}

// Plex lists a kids (or home videos) library first: Plex calls both kinds 'movie'.
const kids = (): Section => ({ key: '1', title: 'Kids', type: 'movie', agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', language: 'en-US', Location: [{ path: '/Volumes/Other/Kids' }] });

test('a CineHarbor folder already in one movie library is not added to another movie library Plex lists first', async () => {
  const changes = await addFolders([
    kids(),
    // The owner's own movie library already holds the CineHarbor folder.
    { key: '2', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', language: 'en-US', Location: [{ path: '/Volumes/Media/Films' }, { path: '/Volumes/Media/CineHarbor/Movies' }] },
    { key: '3', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', scanner: 'Plex TV Series', language: 'en-US', Location: [{ path: '/Volumes/Media/CineHarbor/TV' }] },
  ]);
  assert.deepEqual(changes, [], 'nothing to change: each folder is already in a library of its kind');
  assert.deepEqual(location('1'), ['/Volumes/Other/Kids']);
  assert.deepEqual(location('2'), ['/Volumes/Media/Films', '/Volumes/Media/CineHarbor/Movies']);
});

test('an extra library disk\'s movie folder goes to the movie library that holds the other CineHarbor movies, not to the one Plex lists first', async () => {
  const changes = await addFolders(
    [
      kids(),
      { key: '2', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', language: 'en-US', Location: [{ path: '/Volumes/Media/CineHarbor/Movies' }] },
      { key: '3', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', scanner: 'Plex TV Series', language: 'en-US', Location: [{ path: '/Volumes/Media/CineHarbor/TV' }, { path: '/Volumes/SSD/CineHarbor/TV' }] },
    ],
    [{ slug: 'ssd', name: 'SSD', root: '/Volumes/SSD/CineHarbor' }],
  );
  assert.deepEqual(changes, ['put 2'], 'only the Movies library gets the new folder');
  assert.deepEqual(location('1'), ['/Volumes/Other/Kids'], 'the kids library is left alone');
  assert.deepEqual(location('2'), ['/Volumes/Media/CineHarbor/Movies', '/Volumes/SSD/CineHarbor/Movies']);
});

test('a folder that waited too long behind another change of Plex\'s folders is not given a library of its own', async () => {
  const { oneFolderWriter, writerLimits } = await import('../src/plex/folderwriter.ts');
  const saved = { ...writerLimits };
  let open!: () => void;
  // Another writer holds the turn (a removal of a disk's folders that Plex answers slowly).
  const holder = oneFolderWriter(() => new Promise<void>((r) => (open = r)));
  writerLimits.waitMs = 20;
  try {
    const changes = await addFolders([
      { key: '2', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', language: 'en-US', Location: [{ path: '/Volumes/Media/CineHarbor/Movies' }] },
      // The owner's TV library does not hold the TV folder yet: the add waits for its turn and gives up.
      { key: '3', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', scanner: 'Plex TV Series', language: 'en-US', Location: [{ path: '/Volumes/Media/Shows' }] },
    ]);
    assert.ok(!changes.some((c) => c.startsWith('create')), `no library of our own for a folder that was never refused: ${changes.join(', ')}`);
  } finally {
    Object.assign(writerLimits, saved);
    open();
    await holder;
  }
});
