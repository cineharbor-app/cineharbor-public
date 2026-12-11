// The disk rename's real paths: the real `diskutil` call (a stand-in program on PATH, as on the Mac), the real Plex
// requests (a real HTTP server behind the real PlexClient), and the compose file built from the swept settings.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DiskRename, diskutilRename, volumeFacts } from '../src/system/diskrename.ts';
import { addBeside, backCheck, partOutcome, readItem, takeSnapshot } from '../src/plex/renameplex.ts';
import { buildCompose, changedServices } from '../src/stack/compose.ts';
import { openDb, inTransaction } from '../src/db.ts';
import { SettingsStore } from '../src/settings.ts';
import { rewritePaths } from '../src/system/renamepaths.ts';
import { plexServer, plexSim } from './renamefakes.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-renreal-'));
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const argsFile = path.join(tmp, 'args');
// The stand-in writes each argument on its own line, byte for byte, and answers `info` as the Mac does.
fs.writeFileSync(
  path.join(bin, 'diskutil'),
  `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argsFile}'; done\nif [ "$1" = info ]; then printf '<plist><dict><key>MountPoint</key><string>/Volumes/Movies &amp; TV</string><key>VolumeUUID</key><string>AAAA-1</string><key>VolumeName</key><string>Movies &amp; TV</string><key>FilesystemType</key><string>apfs</string></dict></plist>'; fi\n`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

test('the rename sends `diskutil rename <volume id> <name>` as one argument list, through the real program call with a whole-number limit', async () => {
  fs.rmSync(argsFile, { force: true });
  await diskutilRename('AAAA-1', 'Alder (films) & more');
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').split('\n').filter(Boolean), ['rename', 'AAAA-1', 'Alder (films) & more']);
});

test('a Hebrew name reaches diskutil byte for byte, in NFC', async () => {
  fs.rmSync(argsFile, { force: true });
  // Given in NFD (as a keyboard may send it): sent in NFC.
  const name = 'ספרייה ראשית';
  await diskutilRename('AAAA-1', name.normalize('NFD'));
  const sent = fs.readFileSync(argsFile).toString('utf8').split('\n').filter(Boolean)[2];
  assert.equal(sent, name.normalize('NFC'));
  assert.deepEqual(Buffer.from(sent, 'utf8'), Buffer.from(name.normalize('NFC'), 'utf8'));
});

test("the volume's facts are read from the Mac's answer, its escaped name read back as it is meant", async () => {
  const f = await volumeFacts('AAAA-1');
  assert.deepEqual(f, { mountPoint: '/Volumes/Movies & TV', uuid: 'AAAA-1', name: 'Movies & TV', fsType: 'apfs' });
});

function plexWorld(files: Set<string>) {
  const exists = (f: string) => files.has(f);
  const sim = plexSim({ exists, folderExists: (d) => [...files].some((f) => f.startsWith(`${d}/`)) });
  sim.sections = [
    { key: '1', title: 'Films', type: 'movie', agent: 'tv.plex.agents.movie', locations: ['/Volumes/Main/CineHarbor/Movies'] },
    { key: '2', title: 'Shows', type: 'show', agent: 'tv.plex.agents.series', locations: ['/Volumes/Main/CineHarbor/TV', '/Volumes/Other/TV'] },
  ];
  sim.items = [
    { ratingKey: '11', type: 'movie', section: '1', guid: 'plex://movie/a', addedAt: 1, viewCount: 1, lastViewedAt: 9, Media: [{ id: 101, Part: [{ id: 1001, file: '/Volumes/Main/CineHarbor/Movies/A/a.mkv', Stream: [{ id: 5, streamType: 2, selected: true }, { id: 7, streamType: 3, selected: true }] }] }] },
    { ratingKey: '21', type: 'episode', section: '2', guid: 'plex://episode/1', addedAt: 2, grandparentRatingKey: '30', parentRatingKey: '31', Media: [{ id: 201, Part: [{ id: 2001, file: '/Volumes/Main/CineHarbor/TV/S/e1.mkv' }] }] },
    { ratingKey: '22', type: 'episode', section: '2', guid: 'plex://episode/x', addedAt: 3, Media: [{ id: 202, Part: [{ id: 2002, file: '/Volumes/Other/TV/T/e1.mkv' }] }] },
  ];
  sim.parents = [
    { ratingKey: '30', section: '2', type: 2, addedAt: 2, leafCount: 1, viewedLeafCount: 0 },
    { ratingKey: '31', section: '2', type: 3, addedAt: 2, leafCount: 1, viewedLeafCount: 0 },
  ];
  return sim;
}

test('through a real Plex server: the snapshot holds only the disk\'s titles with their part ids and stream choices; the new folder is added beside the old in the same libraries and order, URL-encoded', async () => {
  const to = '/Volumes/ספרייה & Co';
  const files = new Set(['/Volumes/Main/CineHarbor/Movies/A/a.mkv', '/Volumes/Main/CineHarbor/TV/S/e1.mkv', '/Volumes/Other/TV/T/e1.mkv']);
  const sim = plexWorld(files);
  const srv = await plexServer(sim);
  try {
    const snap = await takeSnapshot(srv.client, '/Volumes/Main');
    assert.deepEqual(snap.items.map((i) => i.key).sort(), ['11', '21']);
    assert.deepEqual(snap.tries.map((t) => t.kind), ['movie', 'episode']);
    const movie = snap.items.find((i) => i.key === '11')!;
    assert.deepEqual(movie.media[0].parts[0], { id: 1001, file: '/Volumes/Main/CineHarbor/Movies/A/a.mkv', audio: 5, sub: 7 });
    assert.deepEqual(snap.parents.map((p) => p.key).sort(), ['30', '31']);
    // The disk renamed: the files are now under the new name.
    for (const f of [...files]) if (f.startsWith('/Volumes/Main/')) (files.delete(f), files.add(to + f.slice('/Volumes/Main'.length)));
    for (const key of ['1', '2']) await addBeside(srv.client, key, '/Volumes/Main', to);
    assert.deepEqual(sim.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', `${to}/CineHarbor/Movies`]);
    assert.deepEqual(sim.sections[1].locations, ['/Volumes/Main/CineHarbor/TV', `${to}/CineHarbor/TV`, '/Volumes/Other/TV']);
    // The request carried the Hebrew letters, the space and the "&" encoded.
    assert.ok(srv.seen.some((s) => s.startsWith('PUT /library/sections/1?') && s.includes(encodeURIComponent(`${to}/CineHarbor/Movies`).replace(/%20/g, '+'))), srv.seen.join('\n'));
    // A scan that keeps the part: same_part, streams compared per part.
    await srv.client.refreshSection('1', `${to}/CineHarbor/Movies/A`);
    const now = await readItem(srv.client, '11', '1', 'movie');
    assert.equal(partOutcome(movie, now, [], '/Volumes/Main', to, true), 'same_part');
    // The same with another selected subtitle: not kept.
    assert.equal(partOutcome({ ...movie, media: [{ id: 101, parts: [{ ...movie.media[0].parts[0], sub: 8 }] }] }, now, [], '/Volumes/Main', to, true), 'not_found');
  } finally {
    srv.stop();
  }
});

test('through a real Plex server: an answer with a new part id beside the old is new_part_beside_old; a title made again under a new key is new_item', async () => {
  for (const mode of ['newpart', 'newitem'] as const) {
    const to = '/Volumes/Alder';
    const files = new Set(['/Volumes/Main/CineHarbor/Movies/A/a.mkv', '/Volumes/Main/CineHarbor/TV/S/e1.mkv']);
    const sim = plexWorld(files);
    sim.mode = mode;
    const srv = await plexServer(sim);
    try {
      const snap = await takeSnapshot(srv.client, '/Volumes/Main');
      files.clear();
      files.add(`${to}/CineHarbor/Movies/A/a.mkv`);
      await addBeside(srv.client, '1', '/Volumes/Main', to);
      await srv.client.refreshSection('1', `${to}/CineHarbor/Movies/A`);
      const movie = snap.items.find((i) => i.key === '11')!;
      const now = await readItem(srv.client, '11', '1', 'movie');
      const others = sim.items.filter((i) => i.ratingKey !== '11' && i.section === '1').map((i) => ({ key: i.ratingKey, kind: 'movie' as const, section: '1', guid: i.guid, media: i.Media.map((m) => ({ id: m.id, parts: m.Part.map((p) => ({ id: p.id, file: p.file })) })) }));
      assert.equal(partOutcome(movie, now, others, '/Volumes/Main', to), mode === 'newpart' ? 'new_part_beside_old' : 'new_item');
    } finally {
      srv.stop();
    }
  }
});

test('through a real Plex server that drops a missing folder on the change: the old folder is said dropped, not put back', async () => {
  const to = '/Volumes/Alder';
  const files = new Set([`${to}/CineHarbor/Movies/A/a.mkv`]);
  const sim = plexWorld(files);
  sim.mode = 'drop_missing';
  const srv = await plexServer(sim);
  try {
    const r = await addBeside(srv.client, '1', '/Volumes/Main', to);
    assert.deepEqual(r, { added: true, oldDropped: true });
    assert.deepEqual(sim.sections[0].locations, [`${to}/CineHarbor/Movies`]);
    assert.equal(sim.puts, 1, 'no second change to put it back');
  } finally {
    srv.stop();
  }
});

test('the compose file built from the swept settings binds the new name: the main disk at /data for the four engines, another disk keeps its slug, and only those definitions change', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'db-'));
  const db = openDb(path.join(dir, 'c.db'));
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: '/Volumes/Main/CineHarbor', libraryDisks: [{ slug: 'second', name: 'Second', root: '/Volumes/Second/CineHarbor' }] } as never);
  const build = () => buildCompose({ libraryRoot: settings.get().libraryRoot!, libraryDisks: settings.get().libraryDisks, uid: 501, gid: 20, timezone: 'UTC', vpn: null });
  const before = build();
  inTransaction(db, () => rewritePaths(db, '/Volumes/Main', '/Volumes/Alder'));
  const after = build();
  const text = JSON.stringify(after);
  assert.ok(!text.includes('/Volumes/Main/'), 'nothing binds the old name');
  for (const s of ['qbittorrent', 'sonarr', 'radarr', 'bazarr']) assert.ok((after.services[s] as { volumes: string[] }).volumes.includes('/Volumes/Alder/CineHarbor:/data'), s);
  assert.deepEqual(changedServices(before, after)!.sort(), ['bazarr', 'qbittorrent', 'radarr', 'sonarr']);
  // Another library disk: its slug stays, qBittorrent's definition does not change.
  const mid = build();
  inTransaction(db, () => rewritePaths(db, '/Volumes/Second', '/Volumes/Cedar'));
  const last = build();
  for (const s of ['sonarr', 'radarr', 'bazarr']) assert.ok((last.services[s] as { volumes: string[] }).volumes.includes('/Volumes/Cedar/CineHarbor:/disks/second'), s);
  assert.deepEqual(changedServices(mid, last)!.sort(), ['bazarr', 'radarr', 'sonarr']);
});

test("the rows' volume ids through the real diskutil call: the id on file is kept, asked once for rows whose free space changed", async () => {
  fs.rmSync(argsFile, { force: true });
  const m = new DiskRename({ facts: (id: string) => volumeFacts(id), remembered: () => [{ root: '/Volumes/Movies & TV/CineHarbor', uuid: 'AAAA-1' }] } as never);
  const row = (free: number) => [{ slug: 'main', root: '/Volumes/Movies & TV/CineHarbor', mounted: true, freeBytes: free }];
  assert.deepEqual(await m.rowIds(row(1)), { main: 'AAAA-1' });
  assert.deepEqual(await m.rowIds(row(2)), { main: 'AAAA-1' });
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').split('\n').filter(Boolean), ['info', '-plist', '/Volumes/Movies & TV']);
});

test("through a real Plex server: the way back's check counts a title whose file is gone as gone, and waits for one listed only under the new name", async () => {
  const files = new Set(['/Volumes/Main/CineHarbor/TV/S/e1.mkv', '/Volumes/Other/TV/T/e1.mkv']);
  const sim = plexWorld(files);
  const srv = await plexServer(sim);
  try {
    const snap = await takeSnapshot(srv.client as never, '/Volumes/Main');
    // The film's file was deleted by the engines; the episode is listed only under the new name.
    sim.items[1].Media[0].Part[0].file = '/Volumes/Alder/CineHarbor/TV/S/e1.mkv';
    assert.deepEqual(await backCheck(srv.client as never, snap, '/Volumes/Alder', (f) => files.has(f)), { missing: 1, gone: 1, moved: 0 });
    sim.items[1].Media[0].Part[0].file = '/Volumes/Main/CineHarbor/TV/S/e1.mkv';
    assert.deepEqual(await backCheck(srv.client as never, snap, '/Volumes/Alder', (f) => files.has(f)), { missing: 0, gone: 1, moved: 0 });
  } finally {
    srv.stop();
  }
});
