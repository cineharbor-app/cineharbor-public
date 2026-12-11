// The direction marks of Hebrew subtitle files through the server's own wiring (buildServer): the machine's gates
// are the real ones (the engines' phase, the holds, the library's locks, the timing machine of the subtitle routes),
// and the scan every subtitle route asks for is the machine's own folder pass.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const top = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-marks-server-'));
process.env.CINEHARBOR_DATA_DIR = path.join(top, 'data');
fs.mkdirSync(process.env.CINEHARBOR_DATA_DIR);

const RLE = String.fromCharCode(0x202b);
const PDF = String.fromCharCode(0x202c);
const RLM = String.fromCharCode(0x200f);
const HELLO = String.fromCharCode(0x05e9, 0x05dc, 0x05d5, 0x05dd);
const T1 = '00:00:12,000 --> 00:00:14,500';
// As the rule of before left a translated file, and as the rule of now wants it.
const OLDER = `1\n${T1}\n${RLM}${HELLO}.${RLM}\n`;
const WRAPPED = `1\n${T1}\n${RLE}${HELLO}.${PDF}\n`;
const PLAIN = `1\n${T1}\n${HELLO}.\n`;
const FOLDER = '/data/Movies/Lumen Fall (2026)';
const HE = `${FOLDER}/Lumen Fall (2026).he.srt`;

/** A whole Core over a library of one film with one Hebrew file; the subtitle engine only lists it. */
async function server() {
  const { buildServer } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const lib = fs.mkdtempSync(path.join(top, 'lib-'));
  const file = path.join(lib, 'Movies', 'Lumen Fall (2026)', 'Lumen Fall (2026).he.srt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, OLDER);
  // An hour old: a file changed within the last minute is left alone for a minute.
  const aged = () => fs.utimesSync(file, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  aged();
  const built = await buildServer(openDb(':memory:'), { logger: false });
  built.settings.update({ libraryRoot: lib });
  const engine = { phase: 'ready', holds: [] as string[] };
  const film = () => ({ radarrId: 7, path: `${FOLDER}/Lumen Fall (2026).mkv`, subtitles: [{ code2: 'he', path: HE, forced: false, hi: false, file_size: fs.statSync(file).size }] });
  const stack = built.stack as unknown as { bazarr: () => unknown; status: () => Promise<unknown>; statusOver: () => unknown; holds: () => string[] };
  stack.bazarr = () => ({
    get: async (p: string) => {
      if (p.startsWith('/movies/history') || p.startsWith('/episodes/history')) return { data: [] };
      if (p.startsWith('/movies')) return { data: [film()] };
      if (p.startsWith('/series')) return { data: [] };
      if (p === '/system/jobs') return { data: [] };
      throw new Error(`unexpected GET ${p}`);
    },
  });
  stack.status = async () => ({ phase: engine.phase });
  // The download engines, asked only how many titles they hold: one film, no show.
  (stack as unknown as { engines: () => unknown }).engines = () => ({ radarr: { get: async () => [{}] }, sonarr: { get: async () => [] } });
  stack.statusOver = () => ({ phase: engine.phase });
  stack.holds = () => engine.holds;
  return { ...built, file, engine, aged };
}

test('through the real server: the first pass marks the library’s Hebrew file, the card’s read says so, the switch takes the marks out again, and with no Plex connected no scan is left owed', async () => {
  const s = await server();
  try {
    await s.app.ready();
    const card = async () => (await s.app.inject({ method: 'GET', url: '/api/subtitles/marks' })).json();
    assert.deepEqual(await card(), { mode: 'wrap', phase: 'running', done: 0, total: null, waiting: null, last: null });
    // The round the server's timer runs two minutes after it is ready.
    await s.marks.round();
    assert.equal(fs.readFileSync(s.file, 'utf8'), WRAPPED);
    const done = await card();
    assert.deepEqual([done.phase, done.last.files, done.last.skipped], ['idle', 1, 0]);
    // With no Plex connected the pass's own line of scans has nobody to tell, and nothing is left owed anywhere.
    await s.marks.scansSettled();
    assert.equal(s.marks.scansWaiting(), 0);
    assert.equal(s.state.get('plex.pendingScans'), null);
    const off = await s.app.inject({ method: 'POST', url: '/api/subtitles/marks', payload: { mode: 'off' } });
    assert.equal(off.statusCode, 200, off.body);
    s.aged();
    await s.marks.round();
    assert.equal(fs.readFileSync(s.file, 'utf8'), PLAIN);
    assert.equal((await card()).mode, 'off');
  } finally {
    await s.app.close();
  }
});

test('through the real server: nothing is written while the engines are held (subtitles stopped on purpose), during Stop everything, or while the engines are not ready; after each, the round goes on', async () => {
  const s = await server();
  try {
    await s.app.ready();
    const waits: [() => void, () => void, string][] = [
      [() => s.engine.holds.push('stop_everything'), () => (s.engine.holds.length = 0), 'stopped'],
      [() => s.state.set('quiet.all', { phase: 'waiting' }), () => s.state.set('quiet.all', { phase: 'idle' }), 'locked'],
      [() => s.state.set('migrate.bazarrStopped', true), () => s.state.set('migrate.bazarrStopped', false), 'stopped'],
      [() => (s.engine.phase = 'error'), () => (s.engine.phase = 'ready'), 'engines'],
    ];
    for (const [on, off, why] of waits) {
      on();
      await s.marks.round();
      assert.equal(fs.readFileSync(s.file, 'utf8'), OLDER, why);
      assert.equal((await s.app.inject({ method: 'GET', url: '/api/subtitles/marks' })).json().waiting, why);
      off();
    }
    await s.marks.round();
    assert.equal(fs.readFileSync(s.file, 'utf8'), WRAPPED);
  } finally {
    await s.app.close();
  }
});

test('through the real server: a half-second step of the marked file is followed by the tidy of its folder, and the file’s count is kept through CineHarbor’s own rewrite', async () => {
  const s = await server();
  try {
    await s.app.ready();
    await s.marks.round();
    const look = async () => (await s.app.inject({ method: 'GET', url: '/api/subtitles/movie/7/timing' })).json().files[0];
    const t0 = await look();
    // The engine's shift: it writes the file anew without the marks (the worst it can do to them).
    const stack = s.stack as unknown as { bazarr: () => { get: unknown; patch?: unknown } };
    const reads = stack.bazarr();
    stack.bazarr = () => ({ ...reads, patch: async () => void fs.writeFileSync(s.file, PLAIN) });
    const step = await s.app.inject({ method: 'POST', url: '/api/subtitles/movie/7/timing', payload: { path: HE, total: 500, origin: t0.origin } });
    assert.equal(step.statusCode, 200, step.body);
    // The file the engine wrote a moment ago is left alone for a minute: the folder is owed, and the round marks it.
    for (let i = 0; i < 100 && !(s.state.get<{ owed: unknown[] }>('subtitles.marks')?.owed ?? []).length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(s.file, 'utf8'), PLAIN);
    s.aged();
    await s.marks.round();
    assert.equal(fs.readFileSync(s.file, 'utf8'), WRAPPED);
    const t = await look();
    assert.deepEqual([t.total, t.known, t.origin], [500, true, t0.origin]);
  } finally {
    await s.app.close();
  }
});
