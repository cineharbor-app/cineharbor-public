// The punctuation trial through the server's own wiring (buildServer): the scan it asks for must be the one that
// only asks Plex. With the other one handed to it (the scan every other subtitle route uses), a tap or a Remove
// would rewrite the Hebrew files of the film's folder (the tidy of their direction marks): the one thing the trial
// promises not to do. Taken from the independent check's probe of pass 2.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rtltrial-server-'));
process.env.CINEHARBOR_DATA_DIR = path.join(top, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR);

// A Hebrew line with the mark of the rule of before at both ends: exactly what the tidy of a folder rewrites.
const WRAPPED = `1\n00:00:12,000 --> 00:00:14,500\n${String.fromCharCode(0x200f, 0x05e9, 0x05dc, 0x05d5, 0x05dd)}.${String.fromCharCode(0x200f)}\n`;
const FOLDER = '/data/Movies/Lumen Fall (2026)';
const NAMES = ['A-wrap', 'B-isolate', 'C-moved', 'D-plain'].map((l) => `Lumen Fall (2026).trial-${l}.he.srt`);
const SIBLINGS = ['Lumen Fall (2026).he.srt', 'Lumen Fall (2026).he.forced.srt', 'Made Up Harbour - S02E06.heb.srt'];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A whole Core over a library in a temp folder, with the trial's record already stored and its four files on the disk. */
async function server(state: 'writing' | 'written') {
  const { buildServer } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const { TRIAL_KEY } = await import('../src/engines/rtltrial.ts');
  const lib = fs.mkdtempSync(path.join(top, 'lib-'));
  const dir = path.join(lib, 'Movies', 'Lumen Fall (2026)');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Lumen Fall (2026).mkv'), 'video');
  for (const n of [...SIBLINGS, ...NAMES]) fs.writeFileSync(path.join(dir, n), WRAPPED);
  const old = new Date(Date.now() - 3_600_000);
  for (const n of SIBLINGS) fs.utimesSync(path.join(dir, n), old, old);
  const built = await buildServer(openDb(':memory:'), { logger: false });
  // Stored, not asked through a request: a request would start Core, and the record must be there before it starts.
  built.settings.update({ libraryRoot: lib });
  assert.equal(built.settings.get().libraryRoot, lib);
  // The subtitle engine, for Remove's one question (where the film is now): it lists the film in its folder.
  (built.stack as unknown as { bazarr: () => unknown }).bazarr = () => ({ get: async () => ({ data: [{ path: `${FOLDER}/Lumen Fall (2026).mkv`, subtitles: [] }] }) });
  built.state.set(TRIAL_KEY, { kind: 'movie', id: 7, at: Date.now(), state, folder: FOLDER, files: NAMES.map((n) => `${FOLDER}/${n}`), counts: {} });
  /** The existing Hebrew files of the folder: their bytes and their times. */
  const siblings = () => SIBLINGS.map((n) => `${n} ${fs.statSync(path.join(dir, n)).mtimeMs} ${fs.readFileSync(path.join(dir, n), 'utf8') === WRAPPED ? 'as it was' : 'CHANGED'}`);
  const trialFiles = () => fs.readdirSync(dir).filter((n) => n.includes('.trial-')).length;
  return { ...built, dir, siblings, trialFiles, TRIAL_KEY };
}

test('through the real server, a tap on the trial and Remove ask Plex to scan the folder and leave every Hebrew file of it as it was', async () => {
  const s = await server('written');
  try {
    await s.app.ready();
    const before = s.siblings();
    // The same film tapped again: answered from the record, and the scan is asked again.
    const tap = await s.app.inject({ method: 'POST', url: '/api/subtitles/movie/7/trial' });
    assert.equal(tap.statusCode, 200, tap.body);
    assert.equal(tap.json().already, true);
    await wait(1000);
    assert.deepEqual(s.siblings(), before);
    // The scan was asked for: with no Plex connected it is owed, by the folder's place on the Mac.
    assert.match(JSON.stringify(s.state.get('plex.pendingScans') ?? null), /Lumen Fall \(2026\)/);
    const rm = await s.app.inject({ method: 'POST', url: '/api/subtitles/trial/remove' });
    assert.equal(rm.statusCode, 200, rm.body);
    assert.equal(rm.json().removed, 4);
    await wait(1000);
    assert.deepEqual(s.siblings(), before);
    assert.equal(s.trialFiles(), 0);
    assert.equal(s.state.get(s.TRIAL_KEY), null);
  } finally {
    await s.app.close();
  }
});

test('through the real server, a writing cut by a restart is cleaned once Core is ready, with every Hebrew file of the folder as it was; an episode is refused', async () => {
  const s = await server('writing');
  try {
    const before = s.siblings();
    await s.app.ready();
    await wait(1000);
    assert.equal(s.state.get(s.TRIAL_KEY), null);
    assert.equal(s.trialFiles(), 0);
    assert.deepEqual(s.siblings(), before);
    const ep = await s.app.inject({ method: 'POST', url: '/api/subtitles/episode/9/trial' });
    assert.deepEqual([ep.statusCode, ep.json().error], [409, 'trial_films_only']);
  } finally {
    await s.app.close();
  }
});
