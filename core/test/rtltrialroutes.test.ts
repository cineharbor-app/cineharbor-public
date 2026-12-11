import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { rtlTrialRoutes } from '../src/routes/rtltrial.ts';
import { subtitleRoutes } from '../src/routes/subtitles.ts';
import { TRIAL_KEY, tempNameOf, writeWhole, type TrialRecord } from '../src/engines/rtltrial.ts';
import { folderScans } from '../src/engines/rtl.ts';

const RLE = '\u202B';
const PDF = '\u202C';
const RLM = '\u200F';
const FOLDER = '/data/Movies/Lumen Fall (2026)';
const VIDEO = `${FOLDER}/Lumen Fall (2026).mkv`;
const HE = `${FOLDER}/Lumen Fall (2026).he.srt`;
const EN = `${FOLDER}/Lumen Fall (2026).en.srt`;
// Another film (8), and an episode (9): the trial is for films only.
const OTHER = '/data/Movies/Cove Line (2025)';
const OTHER_VIDEO = `${OTHER}/Cove Line (2025).mkv`;
const OTHER_HE = `${OTHER}/Cove Line (2025).he.srt`;
const EP_FOLDER = '/data/TV/Made Up Harbour/Season 02';
const EP_VIDEO = `${EP_FOLDER}/Made Up Harbour - S02E05.mkv`;
const EP_HE = `${EP_FOLDER}/Made Up Harbour - S02E05.he.srt`;
const LABELS = ['trial-A-wrap', 'trial-B-isolate', 'trial-C-moved', 'trial-D-plain'];
const namesOf = (video: string) => LABELS.map((l) => `${video}.${l}.he.srt`);
const NAMES = namesOf('Lumen Fall (2026)');
// The title's own Hebrew file as it stands today: the older fix's mark at both ends of each Hebrew line.
const SOURCE = `1\n00:00:12,000 --> 00:00:14,500\n${RLM}- שלום לכולם.${RLM}\n${RLM}מה קרה?${RLM}\n\n2\n00:00:15,000 --> 00:00:17,000\nOK.\n`;

/** A made-up library in a temp folder, a subtitle engine that lists the titles' files, and a Core over them. */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rtltrial-routes-'));
  const host = (p: string) => (p.startsWith('/data/') ? path.join(root, p.slice('/data/'.length)) : null);
  for (const f of [FOLDER, OTHER, EP_FOLDER]) fs.mkdirSync(host(f)!, { recursive: true });
  for (const v of [VIDEO, OTHER_VIDEO, EP_VIDEO]) fs.writeFileSync(host(v)!, 'video');
  for (const s of [HE, OTHER_HE, EP_HE]) fs.writeFileSync(host(s)!, SOURCE);
  fs.writeFileSync(host(EN)!, '1\n00:00:12,000 --> 00:00:14,500\nHello.\n');
  const w = {
    root,
    host: (p: string) => host(p)!,
    mem: new Map<string, unknown>(),
    up: true,
    gets: [] as string[],
    /** The film's video and what the engine lists as its subtitles. */
    video: VIDEO as string | null,
    movieSubs: [
      { code2: 'he', path: HE, forced: false, hi: false },
      { code2: 'en', path: EN, forced: false, hi: false },
      { code2: 'en', path: null, forced: false, hi: false },
    ] as { code2: string; path: string | null; forced: boolean; hi: boolean }[],
    /** Runs while the engine's list is on its way (a second device, a disk that drops off). */
    onList: null as null | (() => void),
    there: true as boolean | null,
    /** The disk's answer for one folder, when it differs from `there`. */
    thereFor: null as null | ((folder: string) => boolean | null | undefined),
    paused: null as string | null,
    scans: [] as string[],
    /** Every whole-file write asked, and what the record said when it was asked; `failAt`: that write (from 1) fails. */
    writes: [] as { file: string; record: TrialRecord | null }[],
    failAt: 0,
    failCode: 'ENOSPC',
    onWrite: null as null | ((n: number) => void),
    logs: [] as string[],
    /** The minute's tick of the Core built last. */
    tick: () => {},
    /** How many times anything was stored. */
    sets: 0,
    /** How far the clock was moved on, in ms; the error every delete fails with (a read-only disk). */
    later: 0,
    noDelete: null as string | null,
  };
  const client = {
    get: async (p: string) => {
      w.gets.push(p);
      await new Promise((r) => setImmediate(r));
      if (w.onList) {
        const on = w.onList;
        w.onList = null;
        on();
      }
      if (!w.up) throw new Error('connect ECONNREFUSED');
      if (p === '/movies?radarrid[]=7') return { data: w.video ? [{ path: w.video, title: 'Lumen Fall', subtitles: w.movieSubs }] : [] };
      if (p === '/movies?radarrid[]=8') return { data: [{ path: OTHER_VIDEO, title: 'Cove Line', subtitles: [{ code2: 'he', path: OTHER_HE, forced: false, hi: false }] }] };
      if (p === '/movies?radarrid[]=6') return { data: [] };
      throw new Error(`unexpected GET ${p}`);
    },
  };
  const store = { get: <T>(k: string) => (w.mem.get(k) as T) ?? null, set: (k: string, v: unknown) => {
      w.sets++;
      w.mem.set(k, structuredClone(v));
    },
  };
  const ctx = () => ({
    stack: { bazarr: () => client } as never,
    store,
    paused: () => w.paused,
    folderThere: (folder: string) => {
      const own = w.thereFor?.(folder);
      return own === undefined ? w.there : own;
    },
    hostPath: host,
    inLibrary: (folder: string) => host(folder) !== null,
    now: () => Date.now() + w.later,
    unlink: (file: string) => {
      if (w.noDelete) throw Object.assign(new Error(`${w.noDelete}: the delete was refused`), { code: w.noDelete });
      fs.unlinkSync(file);
    },
    askPlexScan: async (_k: string, folder: string) => void w.scans.push(folder),
    write: (file: string, text: string) => {
      w.writes.push({ file, record: store.get<TrialRecord>(TRIAL_KEY) });
      w.onWrite?.(w.writes.length);
      if (w.failAt === w.writes.length) throw Object.assign(new Error(`${w.failCode}: the write failed`), { code: w.failCode });
      writeWhole(file, text);
    },
  });
  /** A Core: a new one over the same record and the same disk is CineHarbor after a restart. `ready: false`: built, not yet started. */
  const core = async (opts: { ready?: boolean; over?: Record<string, unknown> } = {}) => {
    const app = Fastify();
    const trial = rtlTrialRoutes({ app, ...ctx(), log: (m: string) => void w.logs.push(m), ...opts.over } as never);
    w.tick = trial.tick;
    if (opts.ready !== false) await app.ready();
    return app;
  };
  const record = () => store.get<TrialRecord>(TRIAL_KEY);
  const files = (folder = FOLDER) => fs.readdirSync(host(folder)!).sort();
  const written = (over: Partial<TrialRecord> = {}): TrialRecord => ({ kind: 'movie', id: 7, at: Date.now() - 5_000, state: 'written', folder: FOLDER, files: NAMES.map((n) => `${FOLDER}/${n}`), counts: {}, ...over });
  return { w, core, record, files, store, written };
}
type App = Awaited<ReturnType<ReturnType<typeof world>['core']>>;
const start = (app: App, url = '/api/subtitles/movie/7/trial') => app.inject({ method: 'POST', url });
const remove = (app: App) => app.inject({ method: 'POST', url: '/api/subtitles/trial/remove' });
const OWN = ['Lumen Fall (2026).en.srt', 'Lumen Fall (2026).he.srt', 'Lumen Fall (2026).mkv'];
const OTHER_OWN = ['Cove Line (2025).he.srt', 'Cove Line (2025).mkv'];

test('a trial writes four files beside the video, each written its own way, changes no existing file, and asks Plex to scan the folder', async () => {
  const { w, core, files, record } = world();
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(files(), [...OWN, ...NAMES].sort());
  const read = (n: string) => fs.readFileSync(path.join(w.host(FOLDER), n), 'utf8');
  // Each file opens with a cue numbered 1 that shows its letter, then the title's own cues, one number up, written one way.
  const head = (l: string) => `1\n00:00:00,000 --> 00:00:05,000\n${l}\n\n2\n00:00:12,000 --> 00:00:14,500\n`;
  const tail = '\n\n3\n00:00:15,000 --> 00:00:17,000\nOK.\n';
  assert.equal(read(NAMES[0]), `${head('A')}${RLE}- שלום לכולם.${PDF}\n${RLE}מה קרה?${PDF}${tail}`);
  assert.equal(read(NAMES[1]), `${head('B')}\u2067- שלום לכולם.\u2069\n\u2067מה קרה?\u2069${tail}`);
  assert.equal(read(NAMES[2]), `${head('C')}.שלום לכולם -\n?מה קרה${tail}`);
  assert.equal(read(NAMES[3]), `${head('D')}- שלום לכולם.\nמה קרה?${tail}`);
  // The title's own files, byte for byte.
  assert.equal(read('Lumen Fall (2026).he.srt'), SOURCE);
  assert.deepEqual(w.scans, [FOLDER]);
  // What the window is told: the four names, in order; what is stored: the title, the files, the counts.
  assert.deepEqual(r.json().trial.files.map((f: { letter: string; label: string; name: string }) => `${f.letter} ${f.label} ${f.name}`), NAMES.map((n, i) => `${'ABCD'[i]} ${LABELS[i]} ${n}`));
  const rec = record()!;
  assert.deepEqual({ kind: rec.kind, id: rec.id, state: rec.state }, { kind: 'movie', id: 7, state: 'written' });
  assert.deepEqual(rec.files, NAMES.map((n) => `${FOLDER}/${n}`));
  assert.deepEqual(rec.counts, { A: { changed: 2, left: 0 }, B: { changed: 2, left: 0 }, C: { changed: 2, left: 0, mixed: 0 }, D: { changed: 2, left: 0 } });
  const view = (await app.inject({ method: 'GET', url: '/api/subtitles/trial' })).json();
  assert.deepEqual({ kind: view.trial.kind, id: view.trial.id, state: view.trial.state, n: view.trial.files.length }, { kind: 'movie', id: 7, state: 'written', n: 4 });
});

test('the scan the trial asks for only asks Plex: a Hebrew file of the folder that holds an embedding or an isolate mark keeps its bytes and its time through the tap and through Remove', async () => {
  const { w, core, files } = world();
  // The film's folder, with files the tidy of direction marks would rewrite: a second Hebrew file of the film, and (as a season's
  // folder has them) another video with its own Hebrew file.
  const siblings: Record<string, string> = {
    'Lumen Fall (2026).heb.srt': `1\n00:00:12,000 --> 00:00:14,500\n${RLE}שלום לכולם.${PDF}\n`,
    'Lumen Fall (2026).he.forced.srt': `1\n00:00:12,000 --> 00:00:14,500\n\u2067שלום לכולם.\u2069\n`,
    'Made Up Harbour - S02E06.he.srt': `1\n00:00:12,000 --> 00:00:14,500\n${RLE}מה קרה?\nכלום.${PDF}\n`,
  };
  for (const [n, text] of Object.entries(siblings)) fs.writeFileSync(path.join(w.host(FOLDER), n), text);
  fs.writeFileSync(path.join(w.host(FOLDER), 'Made Up Harbour - S02E06.mkv'), 'video');
  const old = new Date(Date.now() - 3_600_000);
  for (const n of [...Object.keys(siblings), 'Lumen Fall (2026).he.srt']) fs.utimesSync(path.join(w.host(FOLDER), n), old, old);
  const state = () => Object.fromEntries(files().filter((n) => !NAMES.includes(n)).map((n) => [n, `${fs.statSync(path.join(w.host(FOLDER), n)).mtimeMs} ${fs.readFileSync(path.join(w.host(FOLDER), n)).toString('hex')}`]));
  const before = state();
  // Core's own two scans of a folder, over the real files: the one that tidies the Hebrew files first, and the one that only asks Plex.
  const asked: string[] = [];
  const scans = folderScans({ hostFolder: (f) => w.host(f), there: () => true, want: () => 'wrap', askPlex: async (_k, f) => void asked.push(f), log: () => {} });
  const app = await core({ over: { askPlexScan: scans.scanOnly } });
  assert.equal((await start(app)).statusCode, 200);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(state(), before);
  assert.deepEqual(asked, [w.host(FOLDER)]);
  assert.equal((await remove(app)).statusCode, 200);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(state(), before);
  assert.deepEqual(asked, [w.host(FOLDER), w.host(FOLDER)]);
  // And the other scan, the one a translation or a download asks for, does rewrite them: this test would see it.
  await scans.fixAndScan('movie', FOLDER);
  assert.notDeepEqual(state(), before);
});

test('an episode is refused with a plain code: the trial is for films, nothing is read and nothing is written', async () => {
  const { w, core, files, record } = world();
  const app = await core();
  for (const url of ['/api/subtitles/episode/9/trial', '/api/subtitles/tv/9/trial']) {
    const r = await start(app, url);
    assert.equal(r.statusCode, 409, url);
    assert.equal(r.json().error, 'trial_films_only', url);
  }
  assert.deepEqual(w.gets, []);
  assert.equal(record(), null);
  assert.equal(files(EP_FOLDER).length, 2);
  assert.deepEqual(w.scans, []);
});

test('the record of the trial, with every file it is about to write, is saved before the first file is written', async () => {
  const { w, core } = world();
  await start(await core());
  assert.equal(w.writes.length, 4);
  for (const x of w.writes) {
    assert.equal(x.record?.state, 'writing');
    assert.deepEqual(x.record?.files, NAMES.map((n) => `${FOLDER}/${n}`));
  }
});

test('the same tap twice, or from two devices at once, writes the files once and answers both', async () => {
  const { w, core, files } = world();
  const app = await core();
  const [a, b] = await Promise.all([start(app), start(app)]);
  assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
  assert.equal(w.writes.length, 4);
  assert.deepEqual([a.json().already ?? false, b.json().already ?? false].sort(), [false, true]);
  const c = await start(app);
  assert.equal(c.json().already, true);
  assert.equal(w.writes.length, 4);
  assert.equal(files().length, 7);
  // Plex is asked again at the second tap (an asked scan may have been lost), the engine is not.
  assert.equal(w.gets.length, 2);
});

test('a trial on another film is refused while one exists, also when both were tapped at the same moment, and nothing is written for it', async () => {
  const { w, core, files, record } = world();
  const app = await core();
  const [a, b] = await Promise.all([start(app), start(app, '/api/subtitles/movie/8/trial')]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const lost = a.statusCode === 409 ? a : b;
  assert.equal(lost.json().error, 'trial_elsewhere');
  assert.equal(w.writes.length, 4);
  const kept = record()!;
  // Whichever came first: the other film's folder got nothing.
  assert.deepEqual(kept.id === 7 ? files(OTHER) : files(), kept.id === 7 ? OTHER_OWN : OWN);
  const later = await start(app, `/api/subtitles/movie/${kept.id === 7 ? 8 : 7}/trial`);
  assert.equal(later.statusCode, 409);
  assert.equal(later.json().error, 'trial_elsewhere');
  assert.equal(later.json().trial.id, kept.id);
});

test('with the disk away, or when it cannot be told, nothing is written, no folder is made and no record stays', async () => {
  for (const there of [false, null]) {
    const { w, core, files, record } = world();
    w.there = there;
    const r = await start(await core());
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error, 'trial_disk_away');
    assert.equal(w.writes.length, 0);
    assert.deepEqual(files(), OWN);
    assert.equal(record(), null);
    assert.deepEqual(w.scans, []);
  }
});

test('the disk of the video\'s own folder is asked at the start, also when the Hebrew file sits on a disk that is there', async () => {
  const { w, core, files, record } = world();
  // The engine lists the Hebrew file in another folder (another disk); the video's folder is on a disk that is away.
  w.movieSubs = [{ code2: 'he', path: OTHER_HE, forced: false, hi: false }];
  w.thereFor = (folder) => (folder === FOLDER ? false : true);
  const r = await start(await core());
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'trial_disk_away');
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  // Refused at the start, before any intent was saved.
  assert.equal(w.sets, 0);
  assert.deepEqual(files(), OWN);
});

test('while subtitles are stopped on purpose a trial is refused with that reason, and the engine is not asked', async () => {
  const { w, core, record } = world();
  w.paused = 'subtitles_paused_copy';
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'subtitles_paused_copy');
  assert.deepEqual(w.gets, []);
  assert.equal(record(), null);
  // And through the subtitle routes themselves: the engines held (a disk switch, Stop everything).
  const whole = Fastify();
  const mem = new Map<string, unknown>();
  await whole.register(subtitleRoutes, { stack: { bazarr: () => ({ get: async () => assert.fail('the engine was asked') }), holds: () => ['quiet-all'], configureSubtitles: async () => {}, subtitlesPending: false } as never, secrets: { get: () => ({}), set: () => {} } as never, state: { get: (k: string) => mem.get(k) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) } as never } as never);
  await whole.ready();
  for (const url of ['/api/subtitles/movie/7/trial', '/api/subtitles/trial/remove']) {
    const held = await whole.inject({ method: 'POST', url });
    assert.equal(held.statusCode, 503, url);
    assert.equal(held.json().error, 'subtitles_paused_held', url);
  }
  await whole.close();
});

test('subtitles stopped while the engine was being asked: the gate is asked again after the wait, and nothing is written', async () => {
  const { w, core, record, files } = world();
  w.onList = () => {
    w.paused = 'subtitles_paused_held';
  };
  const r = await start(await core());
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'subtitles_paused_held');
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  assert.deepEqual(files(), OWN);
});

test('a subtitle engine that does not answer has told nothing: refused, nothing written, no record', async () => {
  const { w, core, record, files } = world();
  w.up = false;
  const r = await start(await core());
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'engines_unavailable');
  assert.equal(record(), null);
  assert.deepEqual(files(), OWN);
});

test('a title with no Hebrew .srt file of its own is refused: only inside the video, another format, or none', async () => {
  const { w, core, record } = world();
  const app = await core();
  w.movieSubs = [{ code2: 'he', path: null, forced: false, hi: false }, { code2: 'he', path: `${FOLDER}/Lumen Fall (2026).he.ass`, forced: false, hi: false }, { code2: 'en', path: EN, forced: false, hi: false }];
  const r = await start(app);
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error, 'trial_no_hebrew');
  assert.equal((await start(app, '/api/subtitles/movie/6/trial')).json().error, 'trial_no_hebrew');
  assert.equal(record(), null);
});

test('a trial file is never taken as the title\'s own Hebrew file, also when the engine lists one', async () => {
  const { w, core, record, files } = world();
  // Left by an older trial and listed by the engine as Hebrew; the title's own Hebrew file is gone.
  const stray = `${FOLDER}/${NAMES[3]}`;
  fs.writeFileSync(w.host(stray), SOURCE);
  w.movieSubs = [{ code2: 'he', path: stray, forced: false, hi: false }];
  const r = await start(await core());
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error, 'trial_no_hebrew');
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  assert.equal(fs.readFileSync(w.host(stray), 'utf8'), SOURCE);
  assert.equal(files().length, 4);
});

test('a Hebrew file that is not UTF-8, or that holds no Hebrew line yet, is refused with its own reason and nothing is written', async () => {
  const { w, core, record, files } = world();
  const app = await core();
  // Windows-1255, as an older release brings it.
  fs.writeFileSync(w.host(HE), Buffer.from([0x31, 0x0a, 0x30, 0x30, 0x3a, 0x0a, 0xf9, 0xec, 0xe5, 0xed, 0x2e, 0x0a]));
  const old = await start(app);
  assert.equal(old.statusCode, 409);
  assert.equal(old.json().error, 'trial_not_utf8');
  // Emptied by the engine for a translation that has not ended.
  fs.writeFileSync(w.host(HE), '');
  assert.equal((await start(app)).json().error, 'trial_empty');
  fs.rmSync(w.host(HE));
  assert.equal((await start(app)).json().error, 'trial_unreadable');
  assert.equal(record(), null);
  assert.equal(w.writes.length, 0);
  assert.deepEqual(files(), ['Lumen Fall (2026).en.srt', 'Lumen Fall (2026).mkv']);
});

test('an unusual file is refused before anything is written: a line of 2,001 characters, more than 20,000 cues, line ends of a carriage return alone, more than 5 MB', async () => {
  const { w, core, record, files } = world();
  const app = await core();
  const cue = (n: number, text: string) => `${n}\n00:00:12,000 --> 00:00:14,500\n${text}\n`;
  const odd = [
    cue(1, `א${'.'.repeat(2000)}`),
    Array.from({ length: 20_001 }, (_, i) => cue(i + 1, 'שלום.')).join('\n'),
    SOURCE.replaceAll('\n', '\r'),
    Array.from({ length: 2700 }, (_, i) => cue(i + 1, 'א'.repeat(1000))).join('\n'),
  ];
  assert.ok(Buffer.byteLength(odd[3]) > 5 * 1024 * 1024);
  for (const text of odd) {
    fs.writeFileSync(w.host(HE), text);
    const from = Date.now();
    const r = await start(app);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error, 'trial_odd_file');
    assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`);
  }
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  assert.deepEqual(files(), OWN);
});

test('a film whose first line comes at once still shows its letter in every file: on a line of its own above that first line', async () => {
  const { w, core } = world();
  fs.writeFileSync(w.host(HE), `1\n00:00:00,400 --> 00:00:02,000\nשלום לכולם.\n\n2\n00:00:03,000 --> 00:00:04,000\nמה קרה?\n`);
  assert.equal((await start(await core())).statusCode, 200);
  NAMES.forEach((n, i) => {
    const text = fs.readFileSync(path.join(w.host(FOLDER), n), 'utf8');
    assert.ok(text.startsWith(`1\n00:00:00,400 --> 00:00:02,000\n${'ABCD'[i]}\n`), n);
    assert.ok(text.includes('\n\n2\n00:00:03,000 --> 00:00:04,000\n'), n);
  });
});

test('a video name too long for the trial files to stand beside it is refused with its own reason, and no record stays', async () => {
  const { w, core, record } = world();
  // 230 letters: the video's own name fits a folder (255 at most), a trial file's temporary name does not.
  const long = 'L'.repeat(230);
  w.video = `${FOLDER}/${long}.mkv`;
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'trial_name_too_long');
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  // Another title can be tried at once.
  assert.equal((await start(app, '/api/subtitles/movie/8/trial')).statusCode, 200);
});

test('files that already bear the trial\'s names, and are not of this trial, are never written over and never deleted: the start is refused', async () => {
  const { w, core, record, files } = world();
  const stray = path.join(w.host(FOLDER), NAMES[2]);
  fs.writeFileSync(stray, 'not ours');
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'trial_name_taken');
  assert.equal(w.writes.length, 0);
  assert.equal(record(), null);
  assert.equal(fs.readFileSync(stray, 'utf8'), 'not ours');
  assert.deepEqual(files(), [...OWN, NAMES[2]].sort());
  // Nothing of it is Core's to remove.
  assert.equal((await remove(app)).json().already, true);
  assert.equal(fs.readFileSync(stray, 'utf8'), 'not ours');
});

test('a write that fails in the middle takes back the files already written and leaves no record', async () => {
  const { w, core, record, files } = world();
  w.failAt = 3;
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 500);
  assert.equal(r.json().error, 'trial_write_failed');
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
  // The next tap starts clean.
  w.failAt = 0;
  assert.equal((await start(app)).statusCode, 200);
  assert.equal(files().length, 7);
});

test('a start that fails before any file was written leaves no record: the first write refused, or the disk gone right before it', async () => {
  for (const how of ['write', 'disk', 'name'] as const) {
    const { w, core, record, files } = world();
    let asked = 0;
    if (how === 'write') w.failAt = 1;
    if (how === 'name') Object.assign(w, { failAt: 1, failCode: 'ENAMETOOLONG' });
    // The disk answers for the start, and is gone when the first file is about to be written.
    if (how === 'disk') w.thereFor = () => ++asked <= 2;
    const app = await core();
    const r = await start(app);
    assert.deepEqual([r.statusCode, r.json().error], how === 'write' ? [500, 'trial_write_failed'] : how === 'name' ? [409, 'trial_name_too_long'] : [409, 'trial_disk_away'], how);
    assert.equal(record(), null, how);
    assert.deepEqual(files(), OWN, how);
    // Nothing holds the next title back.
    w.thereFor = null;
    w.failAt = 0;
    assert.equal((await start(app, '/api/subtitles/movie/8/trial')).statusCode, 200, how);
  }
});

test('a disk that drops off in the middle of the writing stops it and says some files may be there; the record stays, and Remove finishes the cleaning when the disk is back', async () => {
  const { w, core, record, files } = world();
  w.onWrite = (n) => {
    if (n === 2) w.there = false;
  };
  const app = await core();
  const r = await start(app);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'trial_disk_dropped');
  // Two were asked, none after the disk was seen gone; what is on the disk cannot be taken back now.
  assert.equal(w.writes.length, 2);
  assert.equal(record()?.state, 'writing');
  const away = await remove(app);
  assert.equal(away.statusCode, 409);
  assert.equal(away.json().error, 'trial_disk_away');
  assert.equal(record()?.state, 'writing');
  w.there = true;
  w.onWrite = null;
  assert.equal((await remove(app)).statusCode, 200);
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
});

test('CineHarbor restarted in the middle of the writing cleans up from the record once it has started: the files it had written and a temporary file are removed, the record cleared', async () => {
  const { w, core, record, files, store, written } = world();
  // What the old Core left: the record, two of the four files, and the third under its temporary name.
  store.set(TRIAL_KEY, written({ state: 'writing' }));
  for (const n of NAMES.slice(0, 2)) fs.writeFileSync(path.join(w.host(FOLDER), n), 'half');
  fs.writeFileSync(tempNameOf(path.join(w.host(FOLDER), NAMES[2])), 'half');
  // Built but not started yet (the library's other disks are registered between the two): nothing is touched.
  const app = await core({ ready: false });
  assert.equal(files().length, 6);
  assert.equal(record()?.state, 'writing');
  await app.ready();
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
  assert.deepEqual(w.scans, [FOLDER]);
});

test('the clean-up after a restart waits while subtitles are stopped on purpose or the disk is away, and is tried again at the next minute\'s tick', async () => {
  const { w, core, record, files, store, written } = world();
  store.set(TRIAL_KEY, written({ state: 'writing' }));
  fs.writeFileSync(path.join(w.host(FOLDER), NAMES[0]), 'half');
  w.paused = 'subtitles_paused_copy';
  const app = await core();
  assert.equal(files().length, 4);
  assert.equal(record()?.state, 'writing');
  w.paused = null;
  w.there = false;
  w.tick();
  assert.equal(files().length, 4);
  assert.equal(record()?.state, 'writing');
  w.there = true;
  w.tick();
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
  // A written trial is the owner's to remove: a tick leaves it alone.
  await start(app);
  w.tick();
  assert.equal(record()?.state, 'written');
  assert.equal(files().length, 7);
  await app.close();
});

test('a writing cut earlier, of a film whose video got another name since: the next tap first removes the old files by the record, then writes the four new ones', async () => {
  const { w, core, record, files, store, written } = world();
  // Cut with the disk away, so the record stayed; two files under the video's old name are on the disk.
  const oldNames = namesOf('Lumen.Fall.2026.1080p');
  store.set(TRIAL_KEY, written({ state: 'writing', files: oldNames.map((n) => `${FOLDER}/${n}`) }));
  for (const n of oldNames.slice(0, 2)) fs.writeFileSync(path.join(w.host(FOLDER), n), 'half');
  w.there = false;
  const app = await core();
  assert.equal(record()?.state, 'writing');
  assert.equal(files().length, 5);
  w.there = true;
  const r = await start(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().already, undefined);
  assert.equal(record()?.state, 'written');
  assert.deepEqual(files(), [...OWN, ...NAMES].sort());
});

test('removing deletes exactly the files of the record, asks Plex to scan, clears the record, and every other file is as it was', async () => {
  const { w, core, record, files } = world();
  const app = await core();
  await start(app);
  // A file that only looks like the trial's, put there by somebody else: not in the record, so not Core's to delete.
  fs.writeFileSync(path.join(w.host(FOLDER), 'Lumen Fall (2026).trial-A-wrap.en.srt'), 'not ours');
  // A temporary name left beside a recorded file goes with it.
  fs.writeFileSync(tempNameOf(path.join(w.host(FOLDER), NAMES[1])), 'half');
  w.scans.length = 0;
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().removed, 4);
  assert.deepEqual(files(), [...OWN, 'Lumen Fall (2026).trial-A-wrap.en.srt'].sort());
  assert.equal(fs.readFileSync(w.host(HE), 'utf8'), SOURCE);
  assert.equal(record(), null);
  assert.deepEqual(w.scans, [FOLDER]);
  // A second tap, or the other device: the same answer, nothing to do.
  const again = await remove(app);
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().already, true);
  assert.deepEqual(w.scans, [FOLDER]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/subtitles/trial' })).json().trial, null);
});

test('a trial file somebody already deleted is no failure: the rest are removed and the record cleared', async () => {
  const { w, core, record, files } = world();
  const app = await core();
  await start(app);
  fs.rmSync(path.join(w.host(FOLDER), NAMES[1]));
  const r = await remove(app);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().removed, 3);
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
});

test('removing with the disk away deletes nothing, keeps the record and says so', async () => {
  for (const there of [false, null]) {
    const { w, core, record, files } = world();
    const app = await core();
    await start(app);
    w.there = there;
    const r = await remove(app);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error, 'trial_disk_away');
    assert.equal(record()?.state, 'written');
    assert.equal(files().length, 7);
  }
});

test('a recorded path whose name is not a trial file name is never deleted', async () => {
  const { w, core, record, files, store } = world();
  const app = await core();
  await start(app);
  // A record spoilt somehow: it names the title's own Hebrew file and the video.
  store.set(TRIAL_KEY, { ...record()!, files: [HE, VIDEO, `${FOLDER}/${NAMES[0]}`] });
  const r = await remove(app);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().removed, 1);
  assert.deepEqual(files(), [...OWN, ...NAMES.slice(1)].sort());
  assert.equal(fs.readFileSync(w.host(HE), 'utf8'), SOURCE);
});

test('a recorded path written with ".." is never deleted, wherever it leads', async () => {
  const { w, core, record, files, store, written } = world();
  // Trial-named files of another film, reached from this film's folder through "..": every path of the record is such.
  const others = namesOf('Cove Line (2025)');
  for (const n of others) fs.writeFileSync(path.join(w.host(OTHER), n), 'another film');
  store.set(TRIAL_KEY, written({ files: others.map((n) => `${FOLDER}/../Cove Line (2025)/${n}`) }));
  const app = await core();
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().removed, 0);
  assert.deepEqual(files(OTHER), [...OTHER_OWN, ...others].sort());
  assert.deepEqual(files(), OWN);
  assert.equal(record(), null);
});

test('removing takes only plain files in the folder of the record\'s first file: not another folder\'s, not a link, not a folder, and a path that leads nowhere does not stop it', async () => {
  const { w, core, record, files, store, written } = world();
  const app = await core();
  const others = namesOf('Cove Line (2025)');
  fs.writeFileSync(path.join(w.host(OTHER), others[0]), 'another film');
  // In the record's own folder: a real trial file, a link that bears a trial name, a folder that bears one.
  const outside = path.join(w.root, 'outside.srt');
  fs.writeFileSync(outside, 'outside the library');
  fs.writeFileSync(path.join(w.host(FOLDER), NAMES[0]), 'ours');
  fs.symlinkSync(outside, path.join(w.host(FOLDER), NAMES[1]));
  fs.mkdirSync(path.join(w.host(FOLDER), NAMES[2]));
  store.set(TRIAL_KEY, written({ files: [`${FOLDER}/${NAMES[0]}`, `/elsewhere/${NAMES[3]}`, `${OTHER}/${others[0]}`, `${FOLDER}/${NAMES[1]}`, `${FOLDER}/${NAMES[2]}`] }));
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().removed, 1);
  assert.deepEqual(files(), [...OWN, NAMES[1], NAMES[2]].sort());
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside the library');
  assert.deepEqual(files(OTHER), [...OTHER_OWN, others[0]].sort());
  assert.equal(record(), null);
});

test('the film\'s folder got another name after the trial: Remove finds the four files in the folder the film is in now, removes them and asks Plex to scan that folder', async () => {
  const { w, core, record, store, written } = world();
  const app = await core();
  await start(app);
  // The engine renamed the folder; the files went with it, the record still names the old place.
  const NOW = '/data/Movies/Lumen Fall (2026) {tmdb-12345}';
  fs.renameSync(w.host(FOLDER), w.host(NOW));
  w.video = `${NOW}/Lumen Fall (2026).mkv`;
  // A file there that only looks like one of them is not this video's trial file.
  fs.writeFileSync(path.join(w.host(NOW), 'Lumen Fall (2026) - Extra.trial-A-wrap.he.srt'), 'not ours');
  w.scans.length = 0;
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual({ removed: r.json().removed, found: r.json().found }, { removed: 4, found: true });
  assert.deepEqual(fs.readdirSync(w.host(NOW)).sort(), [...OWN, 'Lumen Fall (2026) - Extra.trial-A-wrap.he.srt'].sort());
  assert.equal(record(), null);
  assert.deepEqual(w.scans, [NOW]);
  // A record whose files have names too long for the Mac to hold: "not there", not a failure for ever.
  store.set(TRIAL_KEY, written({ files: namesOf('L'.repeat(300)).map((n) => `${NOW}/${n}`) }));
  const long = await remove(app);
  assert.equal(long.statusCode, 200, long.body);
  assert.deepEqual({ removed: long.json().removed, found: long.json().found }, { removed: 0, found: false });
  assert.equal(record(), null);
});

test('trial files that are nowhere to be found are not called removed, and four files of somebody else that bear the present video\'s trial names are not touched', async () => {
  const { w, core, record, files } = world();
  const app = await core();
  await start(app);
  // Ours were deleted by hand; the video got another name; and beside it stand four files under THAT name's trial
  // names, which this trial never wrote.
  // (The folder got another name as well, so Remove goes looking in the folder the film is in now.)
  const NOW = '/data/Movies/Moved';
  for (const n of NAMES) fs.rmSync(path.join(w.host(FOLDER), n));
  fs.renameSync(w.host(FOLDER), w.host(NOW));
  fs.renameSync(path.join(w.host(NOW), 'Lumen Fall (2026).mkv'), path.join(w.host(NOW), 'Lumen.Fall.mkv'));
  w.video = `${NOW}/Lumen.Fall.mkv`;
  const theirs = namesOf('Lumen.Fall');
  for (const n of theirs) fs.writeFileSync(path.join(w.host(NOW), n), 'not ours');
  w.scans.length = 0;
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, removed: 0, found: false });
  assert.equal(record(), null);
  for (const n of theirs) assert.equal(fs.readFileSync(path.join(w.host(NOW), n), 'utf8'), 'not ours', n);
  assert.equal(files(NOW).length, 7);
  assert.deepEqual(w.scans, []);
  // The same when the engine no longer has the film at all.
  const b = world();
  const app2 = await b.core();
  await start(app2);
  fs.renameSync(b.w.host(FOLDER), b.w.host('/data/Movies/Moved'));
  b.w.video = null;
  assert.deepEqual((await remove(app2)).json(), { ok: true, removed: 0, found: false });
  assert.equal(b.record(), null);
});

test('the film\'s folder and its video both got another name: the trial\'s files are found in the present folder by the names the record has, and removed', async () => {
  const { w, core, record } = world();
  const app = await core();
  await start(app);
  const NOW = '/data/Movies/Moved';
  fs.renameSync(w.host(FOLDER), w.host(NOW));
  fs.renameSync(path.join(w.host(NOW), 'Lumen Fall (2026).mkv'), path.join(w.host(NOW), 'Lumen.Fall.mkv'));
  w.video = `${NOW}/Lumen.Fall.mkv`;
  w.scans.length = 0;
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, removed: 4, found: true });
  assert.deepEqual(fs.readdirSync(w.host(NOW)).sort(), ['Lumen Fall (2026).en.srt', 'Lumen Fall (2026).he.srt', 'Lumen.Fall.mkv']);
  assert.equal(record(), null);
  assert.deepEqual(w.scans, [NOW]);
});

test('a record whose first path is in another film\'s folder deletes nothing there: not by Remove, not by the clean-up of a cut writing', async () => {
  const { w, core, record, files, store, written } = world();
  const others = namesOf('Cove Line (2025)');
  for (const n of others) fs.writeFileSync(path.join(w.host(OTHER), n), 'another film');
  // Changed by hand: the record still says film 7, its paths are film 8's folder.
  const spoilt = { files: others.map((n) => `${OTHER}/${n}`) };
  store.set(TRIAL_KEY, written({ ...spoilt, state: 'writing' }));
  const app = await core();
  w.tick();
  assert.deepEqual(files(OTHER), [...OTHER_OWN, ...others].sort());
  assert.equal(record()?.state, 'writing');
  for (const state of ['writing', 'written'] as const) {
    store.set(TRIAL_KEY, written({ ...spoilt, state, ...(state === 'written' ? { folder: undefined } : {}) }));
    const r = await remove(app);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().removed, 0);
    assert.deepEqual(files(OTHER), [...OTHER_OWN, ...others].sort());
    assert.deepEqual(files(), OWN);
    assert.equal(record(), null);
  }
  assert.deepEqual(w.scans, []);
});

test('a trial on a disk that is no longer one of the library\'s disks is let go of: Remove says the files were not found, clears the record, and another film can be tried', async () => {
  const { w, core, record, store, written } = world();
  const GONE = '/disks/old-disk/Movies/Lumen Fall (2026)';
  store.set(TRIAL_KEY, written({ folder: GONE, files: NAMES.map((n) => `${GONE}/${n}`) }));
  // The engine still lists the film there; of that folder it cannot even be told whether its disk is connected.
  w.video = `${GONE}/Lumen Fall (2026).mkv`;
  w.thereFor = (folder) => (folder === GONE ? null : undefined);
  const app = await core();
  assert.equal((await start(app, '/api/subtitles/movie/8/trial')).json().error, 'trial_elsewhere');
  const r = await remove(app);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, removed: 0, found: false });
  assert.equal(record(), null);
  assert.equal((await start(app, '/api/subtitles/movie/8/trial')).statusCode, 200);
});

test('files the system will not delete (a read-only disk): Remove says so, nothing is called removed and the record stays; once it is allowed, Remove removes them', async () => {
  for (const code of ['EROFS', 'EACCES', 'EPERM']) {
    const { w, core, record, files } = world();
    const app = await core();
    await start(app);
    w.noDelete = code;
    const r = await remove(app);
    assert.deepEqual([r.statusCode, r.json().error], [409, 'trial_remove_refused'], code);
    assert.equal(record()?.state, 'written', code);
    assert.equal(files().length, 7, code);
    w.noDelete = null;
    assert.equal((await remove(app)).json().removed, 4, code);
    assert.deepEqual(files(), OWN, code);
  }
});

test('while a cut writing cannot be cleaned, the minute\'s tick says why in the log once an hour, not once a minute', async () => {
  const { w, core, record, store, written } = world();
  store.set(TRIAL_KEY, written({ state: 'writing' }));
  fs.writeFileSync(path.join(w.host(FOLDER), NAMES[0]), 'half');
  w.noDelete = 'EROFS';
  await core();
  const said = () => w.logs.filter((l) => /cannot be cleaned up now/.test(l));
  for (let i = 0; i < 30; i++) w.tick();
  assert.equal(said().length, 1);
  assert.match(said()[0], /does not allow the files to be deleted/);
  w.later = 61 * 60_000;
  w.there = false;
  for (let i = 0; i < 30; i++) w.tick();
  assert.equal(said().length, 2);
  assert.match(said()[1], /disk is not connected/);
  assert.equal(record()?.state, 'writing');
  // Allowed again: the next tick cleans it and says so.
  w.noDelete = null;
  w.there = true;
  w.tick();
  assert.equal(record(), null);
  assert.match(w.logs.at(-1)!, /was cleaned up \(1 files removed\)/);
});

test('Remove reads the gate and the record again after its wait for the engine: stopped meanwhile, removed meanwhile, or another trial meanwhile, it deletes nothing', async () => {
  const cases = {
    stopped: (x: ReturnType<typeof world>) => void (x.w.paused = 'subtitles_paused_held'),
    gone: (x: ReturnType<typeof world>) => x.store.set(TRIAL_KEY, null),
    another: (x: ReturnType<typeof world>) => x.store.set(TRIAL_KEY, x.written({ at: Date.now() + 1000 })),
  };
  for (const [name, change] of Object.entries(cases)) {
    const x = world();
    const app = await x.core();
    await start(app);
    x.w.onList = () => change(x);
    const r = await remove(app);
    if (name === 'stopped') assert.deepEqual([r.statusCode, r.json().error], [503, 'subtitles_paused_held']);
    if (name === 'gone') assert.deepEqual(r.json(), { ok: true, already: true, removed: 0 });
    if (name === 'another') assert.deepEqual([r.statusCode, r.json().error], [409, 'trial_changed']);
    assert.equal(x.files().length, 7, name);
    if (name !== 'gone') assert.ok(x.record(), name);
  }
});

test('looking for the files in the film\'s present folder: an engine that does not answer, or a disk that is away, keeps the record and says so', async () => {
  const { w, core, record } = world();
  const app = await core();
  await start(app);
  const NOW = '/data/Movies/Renamed';
  fs.renameSync(w.host(FOLDER), w.host(NOW));
  w.video = `${NOW}/Lumen Fall (2026).mkv`;
  w.up = false;
  const silent = await remove(app);
  assert.deepEqual([silent.statusCode, silent.json().error], [503, 'engines_unavailable']);
  assert.equal(record()?.state, 'written');
  w.up = true;
  w.thereFor = (folder) => (folder === NOW ? false : undefined);
  const away = await remove(app);
  assert.deepEqual([away.statusCode, away.json().error], [409, 'trial_disk_away']);
  assert.equal(record()?.state, 'written');
  assert.equal(fs.readdirSync(w.host(NOW)).length, 7);
  // Two taps at once, the disk back: the files are removed once, and the second is told there was nothing left to do.
  w.thereFor = null;
  const [a, b] = await Promise.all([remove(app), remove(app)]);
  assert.deepEqual([a.json().removed, b.json().removed].sort(), [0, 4]);
  assert.equal(record(), null);
  assert.equal(fs.readdirSync(w.host(NOW)).length, 3);
});
