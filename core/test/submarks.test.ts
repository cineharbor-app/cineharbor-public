// The direction marks of every Hebrew subtitle file (routes/submarks.ts, docs/STATE-MACHINES.md 9.22): the whole
// pass, its gates, its saved place, the owner's switch, the folders owed, the sweep, the guard of every path, the
// memory of what was judged and the line of scans. A made-up library in a temp folder, a made-up subtitle engine that
// only lists, and everything of the Mac's side replaced.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { DAILY_MS, marksMachine } from '../src/routes/submarks.ts';
import { MARKS_FILES_KEY, MARKS_FIRST_KEY, MARKS_KEY, MARKS_MODE_KEY, MARKS_SCANS_KEY, countTitles, readMarks } from '../src/engines/submarks.ts';

// The marks by their numbers: nobody can see them in a file.
const RLE = String.fromCharCode(0x202b);
const PDF = String.fromCharCode(0x202c);
const RLM = String.fromCharCode(0x200f);
const ANY_MARK = new RegExp(`[${[0x200e, 0x200f, 0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((c) => String.fromCharCode(c)).join('')}]`);
const T1 = '00:00:12,000 --> 00:00:14,500';
const PLAIN = `1\n${T1}\nשלום לכולם.\nמה קרה?\n`;
const WRAPPED = `1\n${T1}\n${RLE}שלום לכולם.${PDF}\n${RLE}מה קרה?${PDF}\n`;
/** The rule of before: a right-to-left mark at both ends of each Hebrew line. */
const OLDER = `1\n${T1}\n${RLM}שלום לכולם.${RLM}\n${RLM}מה קרה?${RLM}\n`;
const ENGLISH = `1\n${T1}\nHello, all.\n`;

type Sub = { code2: string; path: string | null; forced: boolean; hi: boolean; file_size: number };

/** A library, an engine that lists it, and a machine over them. A second `machine()` over the same world is Core after a restart. */
function world() {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-marks-'));
  const host = (p: string) => path.join(lib, p.slice('/data'.length));
  const mem = new Map<string, unknown>();
  const w = {
    lib,
    host,
    mem,
    movies: [] as unknown[],
    series: [] as unknown[],
    episodes: new Map<number, unknown[]>(),
    history: { movie: [] as { action: number; subtitles_path: string | null }[], tv: [] as { action: number; subtitles_path: string | null }[] },
    /** GETs asked of the engine, and the ones that fail (by a part of their address). */
    gets: [] as string[],
    /** The history pages the sweep handed to the count of downloads per site (kind and number of rows). */
    handed: [] as string[],
    failing: null as string | null,
    /** How many titles the download engines hold (null: they cannot be asked); not set: as many as the lists hold. */
    titles: undefined as { films: number | null; shows: number | null } | undefined,
    stopped: null as 'stopped' | 'locked' | null,
    ready: true,
    watching: false as boolean | null,
    /** What plays now through Plex, by the video files' places on the Mac; null: it cannot be told. */
    playing: [] as string[] | null,
    /** Folders (as the engines see them) whose disk is away. */
    away: new Set<string>(),
    /** Files with a timing act out, and what the timing machine was told (before each write). */
    acts: new Set<string>(),
    told: [] as string[],
    onTold: null as null | ((p: string) => void),
    /** Called at every question about a folder's disk (the first thing asked of each file). */
    onThere: null as null | ((folder: string) => void),
    /** A file whose look-up stops Core dead (a crash in the middle of a pass). */
    crashAt: null as string | null,
    /** What Plex was asked: by the pass's own line (one folder at a time), and by a folder's pass. */
    plex: [] as string[],
    scanAnswer: 'ok' as 'ok' | 'busy' | 'failed' | 'none',
    asked: [] as string[],
    owedScans: [] as string[],
    sleeps: [] as number[],
    onSleep: null as null | ((n: number) => void),
    onSet: null as null | ((key: string, value: unknown) => void),
    sets: [] as string[],
    clock: 1_800_000_000_000,
    knownMax: undefined as number | undefined,
    fileLimitMs: undefined as number | undefined,
    /** The first look at a disk in a pass (the test's own sleeping disk), and how long it may take. */
    wake: undefined as undefined | ((root: string) => Promise<unknown>),
    wakeLimitMs: undefined as number | undefined,
    logs: [] as string[],
  };
  const store = {
    get: <T>(k: string) => (mem.get(k) as T) ?? null,
    set: (k: string, v: unknown) => {
      w.onSet?.(k, v);
      w.sets.push(k);
      mem.set(k, JSON.parse(JSON.stringify(v)));
    },
  };
  const sub = (p: string, code2: string): Sub => ({ code2, path: p, forced: false, hi: false, file_size: fs.existsSync(host(p)) ? fs.statSync(host(p)).size : 0 });
  /** Writes a subtitle file (an hour old, so a write shows in its time). */
  const put = (p: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(host(p)), { recursive: true });
    fs.writeFileSync(host(p), content);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(host(p), old, old);
  };
  const film = (id: number, name: string, files: Record<string, string | Buffer | null>) => {
    const folder = `/data/Movies/${name}`;
    const subtitles: Sub[] = [];
    for (const [tail, content] of Object.entries(files)) {
      const p = `${folder}/${name}.${tail}`;
      if (content != null) put(p, content);
      subtitles.push(sub(p, /^(he|heb)\b/.test(tail) || tail.includes('trial-') ? 'he' : tail.split('.')[0]));
    }
    // A Hebrew track inside the video: listed with no path.
    subtitles.push({ code2: 'he', path: null, forced: false, hi: false, file_size: 0 });
    w.movies.push({ radarrId: id, path: `${folder}/${name}.mkv`, subtitles });
    return folder;
  };
  const episode = (seriesId: number, id: number, show: string, n: number, content: string) => {
    const folder = `/data/TV/${show}/Season 01`;
    const p = `${folder}/${show} - S01E0${n}.he.srt`;
    put(p, content);
    if (!(w.series as { sonarrSeriesId: number }[]).some((s) => s.sonarrSeriesId === seriesId)) w.series.push({ sonarrSeriesId: seriesId, title: show });
    w.episodes.set(seriesId, [...(w.episodes.get(seriesId) ?? []), { sonarrEpisodeId: id, sonarrSeriesId: seriesId, season: 1, episode: n, path: `${folder}/${show} - S01E0${n}.mkv`, subtitles: [sub(p, 'he')] }]);
    return p;
  };
  /** The engine's answers; a test replaces one to send another shape. */
  const answers: Record<string, () => unknown> = {
    movies: () => ({ data: w.movies, total: w.movies.length }),
    series: () => ({ data: w.series, total: w.series.length }),
  };
  const bazarr = {
    get: async <T>(p: string): Promise<T> => {
      w.gets.push(p);
      if (w.failing && p.includes(w.failing)) throw new Error('The operation was aborted due to timeout');
      if (p === '/movies?start=0&length=-1') return answers.movies() as T;
      if (p === '/series?start=0&length=-1') return answers.series() as T;
      const s = /^\/episodes\?seriesid\[\]=(\d+)$/.exec(p);
      if (s) return (answers.episodes ? answers.episodes() : { data: w.episodes.get(Number(s[1])) ?? [] }) as T;
      if (p === '/movies/history?start=0&length=100') return { data: w.history.movie } as T;
      if (p === '/episodes/history?start=0&length=100') return { data: w.history.tv } as T;
      throw new Error(`unexpected GET ${p}`);
    },
  };
  const machine = () => {
    const app = Fastify();
    const m = marksMachine({
      app,
      store,
      bazarr: () => bazarr,
      historyRead: (kind, rows) => void w.handed.push(`${kind} ${rows.length}`),
      stopped: () => w.stopped,
      enginesReady: async () => w.ready,
      watching: async () => w.watching,
      playing: async () => w.playing,
      there: (folder) => {
        w.onThere?.(folder);
        return ![...w.away].some((a) => folder === a || folder.startsWith(`${a}/`));
      },
      hostPath: (p) => (p === '/data' || p.startsWith('/data/') ? host(p) : p),
      roots: () => [lib],
      titles: async () => w.titles ?? { films: w.movies.length, shows: w.series.length },
      knownMax: w.knownMax,
      fileLimitMs: w.fileLimitMs,
      wake: w.wake ? (root) => w.wake!(root) : undefined,
      wakeLimitMs: w.wakeLimitMs,
      timing: () => ({
        actOut: (p) => {
          if (p === w.crashAt) throw new Error('Core stopped here');
          return w.acts.has(p);
        },
        rewritten: (p, from, to) => {
          w.onTold?.(p);
          w.told.push(`${path.posix.basename(p)} ${from} ${to}`);
        },
        notRewritten: (p) => void w.told.push(`NOT ${path.posix.basename(p)}`),
      }),
      oweScan: (f) => void w.owedScans.push(f),
      askPlex: async (_k, f) => void w.asked.push(f),
      scanNow: async (_k, f) => {
        if (w.scanAnswer === 'ok') w.plex.push(f);
        return w.scanAnswer;
      },
      log: (l) => void w.logs.push(l),
      now: () => w.clock,
      sleep: async (ms) => {
        w.sleeps.push(ms);
        w.onSleep?.(w.sleeps.length);
      },
    });
    /** A round, and the line of scans it woke run to its end. */
    const go = async () => {
      await m.round();
      await m.scansSettled();
    };
    return { app, ...m, go };
  };
  const read = (p: string) => fs.readFileSync(host(p), 'utf8');
  const stamp = (p: string) => `${fs.statSync(host(p)).mtimeMs} ${fs.readFileSync(host(p)).toString('hex')}`;
  const record = () => readMarks(store)!;
  return { ...w, w, store, answers, film, episode, put, machine, read, stamp, record };
}

/** A small library: three films (one with every kind of file beside it) and a show of three episodes in one season's folder. */
function library(x: ReturnType<typeof world>) {
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': PLAIN, 'en.srt': ENGLISH, 'he.ass': PLAIN, 'trial-A-wrap.he.srt': PLAIN, 'he.forced.srt': null });
  const b = x.film(2, 'Quiet Harbour (2025)', { 'he.srt': OLDER });
  const c = x.film(3, 'Paper Kites (2024)', { 'he.srt': WRAPPED });
  const eps = [1, 2, 3].map((n) => x.episode(4, 40 + n, 'Made Up Harbour', n, PLAIN));
  return { a, b, c, eps, he: (folder: string) => `${folder}/${path.posix.basename(folder)}.he.srt` };
}
/** The counts that are not 0. */
/** (The small library lists one file that is not on the disk: `missing` is asked about where it matters.) */
const some = (c: object) => Object.fromEntries(Object.entries(c).filter(([k, n]) => n && k !== 'missing'));

test('after the update the first whole pass starts by itself: every Hebrew .srt file the engine lists, of films and of episodes, is marked line by line; another language, another kind of file, a trial file, a track inside the video and a file that is not there are left', async () => {
  const x = world();
  const l = library(x);
  const before = { en: x.stamp(`${l.a}/Lumen Fall (2026).en.srt`), ass: x.stamp(`${l.a}/Lumen Fall (2026).he.ass`), trial: x.stamp(`${l.a}/Lumen Fall (2026).trial-A-wrap.he.srt`), right: x.stamp(l.he(l.c)) };
  const m = x.machine();
  assert.equal(x.store.get(MARKS_KEY), null);
  await m.go();
  for (const p of [l.he(l.a), l.he(l.b), ...l.eps]) assert.equal(x.read(p), WRAPPED, p);
  assert.deepEqual({ en: x.stamp(`${l.a}/Lumen Fall (2026).en.srt`), ass: x.stamp(`${l.a}/Lumen Fall (2026).he.ass`), trial: x.stamp(`${l.a}/Lumen Fall (2026).trial-A-wrap.he.srt`), right: x.stamp(l.he(l.c)) }, before);
  // No file was made for the one the engine lists and the disk does not have.
  assert.ok(!fs.existsSync(x.host(`${l.a}/Lumen Fall (2026).he.forced.srt`)));
  const r = x.record();
  assert.deepEqual([r.mode, r.phase, r.why, r.cursor, r.total, r.done], ['wrap', 'idle', 'first', null, 7, 7]);
  assert.deepEqual(some(r.counts), { changed: 5, alreadyRight: 1 });
  // Every listed file is in exactly one count: the one that is not on the disk too.
  assert.equal(r.counts.missing, 1);
  assert.equal(Object.values(r.counts).reduce((a, n) => a + n, 0), r.total);
  assert.deepEqual(r.lastWhole, { at: x.w.clock, mode: 'wrap', total: 7, counts: r.counts, titles: 4, films: 3, shows: 1 });
  // The timing machine was told every file's size to come, and no write was taken back.
  assert.equal(x.w.told.length, 5);
  assert.ok(x.w.told.includes(`Lumen Fall (2026).he.srt ${Buffer.byteLength(PLAIN)} ${Buffer.byteLength(WRAPPED)}`));
});

test('a second whole pass over a library already marked reads no file, writes none, asks Plex for nothing and tells the timing machine nothing: the rule keeps no writer going', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  const files = [l.he(l.a), l.he(l.b), l.he(l.c), ...l.eps];
  const after = files.map(x.stamp);
  const [plex, told] = [x.w.plex.length, x.w.told.length];
  // A day later the daily pass runs by itself.
  x.w.clock += DAILY_MS;
  await m.go();
  assert.deepEqual(files.map(x.stamp), after);
  assert.deepEqual([x.w.plex.length, x.w.told.length, x.w.asked.length], [plex, told, 0]);
  const r = x.record();
  assert.deepEqual([r.phase, r.why, some(r.counts)], ['idle', 'daily', { alreadyRight: 6 }]);
});

test('a file whose size and time are as they were when it was judged is not read again; one whose time changed is read and, when it needs it, written', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  // A file with a time the test can give again exactly, judged once more by the next day's pass.
  const same = x.host(l.he(l.b));
  const when = new Date(Date.now() - 7_200_000);
  fs.utimesSync(same, when, when);
  x.w.clock += DAILY_MS;
  await m.go();
  assert.deepEqual(some(x.record().counts), { alreadyRight: 6 });
  // Another text of the very same size, put there with the very same time: only reading the file could tell.
  const st = fs.statSync(same);
  const swapped = WRAPPED.replace('שלום', 'שלומ');
  assert.equal(Buffer.byteLength(swapped), st.size);
  fs.writeFileSync(same, swapped.replace(RLE, '').replace(PDF, '') + RLE + PDF);
  fs.utimesSync(same, when, when);
  assert.equal(fs.statSync(same).mtimeMs, st.mtimeMs);
  // And a file the engine replaced: another time.
  x.put(l.he(l.a), PLAIN);
  x.w.clock += DAILY_MS;
  await m.go();
  // The first was not read (it would have been rewritten: its marks are in the wrong place); the second was written.
  assert.notEqual(x.read(l.he(l.b)), WRAPPED);
  assert.equal(x.read(l.he(l.a)), WRAPPED);
  assert.deepEqual(some(x.record().counts), { changed: 1, alreadyRight: 5 });
  // What was judged is stored by a hash of the path: no path and no name in it.
  assert.doesNotMatch(JSON.stringify(x.store.get(MARKS_FILES_KEY)), /Lumen|Harbour|\/data|srt/);
  // After a restart the stored memory serves: again nothing is read.
  x.w.clock += DAILY_MS;
  const again = x.machine();
  await again.go();
  assert.notEqual(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual(some(x.record().counts), { alreadyRight: 6 });
  // The other mode is another question: every file is read again, and this one too is made right.
  again.setMode('off');
  await again.go();
  assert.ok(!ANY_MARK.test(x.read(l.he(l.b))));
});

test('Plex is asked for the folders of a pass one at a time, each folder once however many of its files were written, with five seconds between the asks; a folder with nothing written is not asked', async () => {
  const x = world();
  const l = library(x);
  const season = path.dirname(x.host(l.eps[0]));
  const m = x.machine();
  await m.go();
  assert.deepEqual(x.w.plex.sort(), [x.host(l.a), x.host(l.b), season].sort());
  assert.ok(!x.w.plex.includes(x.host(l.c)));
  assert.equal(x.w.sleeps.filter((ms) => ms === 5000).length, 3);
  // Nothing of it went through the folder passes' way (Plex's own owed list, sent whole at every retry).
  assert.deepEqual([x.w.asked, x.w.owedScans], [[], []]);
  assert.deepEqual(x.store.get(MARKS_SCANS_KEY), []);
  assert.equal(m.scansWaiting(), 0);
});

test('the folders of a pass are not told to Plex during a viewing: they wait in their own stored line, and go on one at a time once nobody watches; a library Plex is scanning is asked again later; with no Plex nobody is told', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  // Somebody starts watching right as the pass ends its writing (the first ask finds the viewing).
  x.w.onTold = () => {
    if (x.w.told.length === 4) x.w.watching = true;
  };
  await m.go();
  x.w.onTold = null;
  assert.deepEqual(x.w.plex, []);
  assert.equal(m.scansWaiting(), 3);
  assert.equal((x.store.get<unknown[]>(MARKS_SCANS_KEY) ?? []).length, 3);
  // Still watching at the next round: nothing is asked.
  await m.go();
  assert.deepEqual(x.w.plex, []);
  // The viewing is over, and Plex is scanning that library: the same folder waits, nothing is dropped.
  x.w.watching = false;
  x.w.scanAnswer = 'busy';
  await m.go();
  assert.deepEqual([x.w.plex.length, m.scansWaiting()], [0, 3]);
  // Plex not answering: the same.
  x.w.scanAnswer = 'failed';
  await m.go();
  assert.equal(m.scansWaiting(), 3);
  // After a restart the line is read from the store and handed over.
  x.w.scanAnswer = 'ok';
  const again = x.machine();
  await again.go();
  assert.equal(x.w.plex.length, 3);
  assert.equal(again.scansWaiting(), 0);
  // No Plex connected (or no library of it covers the folder): the line empties with nobody told.
  const y = world();
  library(y);
  y.w.scanAnswer = 'none';
  const n = y.machine();
  await n.go();
  assert.deepEqual([y.w.plex, n.scansWaiting()], [[], 0]);
});

test('the note of the first whole pass (when, the mode, how many files) is written before the first file is written, and no later pass writes over it; when it cannot be written, no file is written', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  const files = [l.he(l.a), l.he(l.b), ...l.eps];
  const before = files.map(x.stamp);
  // The note cannot be saved: the pass writes nothing, and says so.
  x.w.onSet = (key) => {
    if (key === MARKS_FIRST_KEY) throw new Error('database is locked');
  };
  await m.go();
  assert.deepEqual(files.map(x.stamp), before);
  assert.equal(x.w.told.length, 0);
  assert.ok(x.w.logs.some((line) => /note of the first pass could not be written/.test(line)));
  let filesWhenNoted: string | null = null;
  x.w.onSet = (key) => {
    if (key === MARKS_FIRST_KEY) filesWhenNoted = files.map(x.read).join('|');
  };
  await m.go();
  assert.equal(filesWhenNoted, [PLAIN, OLDER, PLAIN, PLAIN, PLAIN].join('|'));
  const first = x.store.get(MARKS_FIRST_KEY);
  assert.deepEqual(first, { at: x.w.clock, mode: 'wrap', total: 7 });
  assert.equal(m.setMode('off').ok, true);
  await m.go();
  assert.deepEqual(x.store.get(MARKS_FIRST_KEY), first);
});

test('the pass is saved as running, and marked before its first write; cut by a restart in the middle, it carries on from its saved place, no file is written twice, and the folders written before the cut are still told to Plex', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  // Right before the very first write of the pass: what does the record say?
  let atFirstWrite: string | null = null;
  x.w.onTold = () => (atFirstWrite ??= `${x.record().phase} dirty=${x.record().dirty === true} ${x.read(l.he(l.a)) === PLAIN ? 'nothing written' : 'written'}`);
  // Core stops dead when the pass reaches the season's first episode: two films are written, nothing of it saved yet.
  x.w.crashAt = l.eps[0];
  await m.round();
  assert.equal(atFirstWrite, 'running dirty=true nothing written');
  const cut = x.record();
  assert.deepEqual([cut.phase, cut.cursor, cut.done, cut.dirty], ['running', null, 0, true]);
  assert.deepEqual([x.read(l.he(l.a)), x.read(l.he(l.b))], [WRAPPED, WRAPPED]);
  assert.deepEqual(x.w.plex, []);
  const stamps = [l.he(l.a), l.he(l.b), l.he(l.c)].map(x.stamp);
  const written = x.w.told.length;
  // The restarted Core: a new machine over the same store and the same disk.
  x.w.crashAt = null;
  x.w.onTold = null;
  const again = x.machine();
  await again.go();
  const r = x.record();
  assert.deepEqual([r.phase, r.done, r.total, r.dirty], ['idle', 7, 7, undefined]);
  assert.deepEqual(some(r.counts), { changed: 3, alreadyRight: 3 });
  assert.equal(x.w.told.length, written + 3);
  assert.deepEqual([l.he(l.a), l.he(l.b), l.he(l.c)].map(x.stamp), stamps);
  for (const p of l.eps) assert.equal(x.read(p), WRAPPED);
  // The two films written before the cut were found right this time: Plex is told of them all the same.
  for (const f of [l.a, l.b]) assert.ok((x.w.plex as string[]).includes(x.host(f)), f);
  assert.ok((x.w.plex as string[]).includes(path.dirname(x.host(l.eps[0]))));
});

test('the place, the counts and the scans to ask are saved once for every 20 folders, not once for every folder', async () => {
  const x = world();
  Array.from({ length: 45 }, (_, i) => x.film(100 + i, `Film ${String(i).padStart(2, '0')} (2020)`, { 'he.srt': PLAIN }));
  const m = x.machine();
  await m.go();
  assert.deepEqual([x.record().phase, x.record().done], ['idle', 45]);
  const writes = (key: string) => x.w.sets.filter((k) => k === key).length;
  // The record: its making, the list's size, and for each of the three stretches a mark and a save, then the end.
  assert.ok(writes(MARKS_KEY) <= 12, `${writes(MARKS_KEY)} writes of the record`);
  // The line of scans: saved by the pass once a stretch, and by the asking once for every 20 folders told.
  assert.ok(writes(MARKS_SCANS_KEY) <= 8, `${writes(MARKS_SCANS_KEY)} writes of the scans`);
  assert.ok(writes(MARKS_FILES_KEY) <= 2, `${writes(MARKS_FILES_KEY)} writes of what was judged`);
  assert.equal(x.w.plex.length, 45);
});

test('taking the marks out of everything answers at once and runs behind the saved phase; afterwards no file has a direction mark, and "mark again" gives back exactly the marked files', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  const files = [l.he(l.a), l.he(l.b), l.he(l.c), ...l.eps];
  const marked = files.map(x.read);
  // The switch: saved and answered with no file touched yet.
  x.w.watching = true;
  assert.deepEqual(m.setMode('off'), { ok: true });
  assert.equal(x.store.get(MARKS_MODE_KEY), 'off');
  assert.deepEqual([x.record().mode, x.record().phase, x.record().why], ['off', 'running', 'mode']);
  assert.deepEqual(files.map(x.read), marked);
  x.w.watching = false;
  await m.go();
  for (const p of files) {
    assert.equal(x.read(p), PLAIN, p);
    assert.ok(!ANY_MARK.test(x.read(p)), p);
  }
  assert.deepEqual([x.record().phase, some(x.record().counts), x.record().lastWhole?.mode], ['idle', { changed: 6 }, 'off']);
  assert.deepEqual(m.setMode('wrap'), { ok: true });
  await m.go();
  assert.deepEqual(files.map(x.read), marked);
});

test('the same switch tapped twice, or from two devices, starts one pass; the second answer says it is already so', async () => {
  const x = world();
  library(x);
  const m = x.machine();
  await m.go();
  x.w.watching = true;
  assert.deepEqual(m.setMode('off'), { ok: true });
  const started = x.record().started;
  assert.deepEqual(m.setMode('off'), { ok: true, already: true });
  assert.equal(x.record().started, started);
  x.w.watching = false;
  await m.go();
  // And once the pass ended: still "already", and no new pass.
  assert.deepEqual(m.setMode('off'), { ok: true, already: true });
  assert.equal(x.record().phase, 'idle');
});

test('a mode changed in the middle of a pass stops that pass at its very next file: nothing more is written for the old mode, and the pass begins anew for the new one', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  // The owner switches the marks off while the first pass is about to write its second file.
  x.w.onTold = () => {
    if (x.w.told.length === 1) assert.deepEqual(m.setMode('off'), { ok: true });
  };
  await m.go();
  // Told for the old mode: the first file, and the second, whose write was refused right before its rename and
  // taken back. No more.
  const wraps = x.w.told.filter((t) => t.endsWith(` ${Buffer.byteLength(WRAPPED)}`));
  assert.equal(wraps.length, 2);
  assert.equal(x.w.told.filter((t) => t.startsWith('NOT ')).length, 1);
  const r = x.record();
  assert.deepEqual([r.mode, r.phase, r.done], ['off', 'idle', 7]);
  for (const p of [l.he(l.a), l.he(l.b), l.he(l.c), ...l.eps]) assert.equal(x.read(p), PLAIN, p);
});

test('nothing is written while subtitles are stopped on purpose, while the library is locked, or while the engines are not ready; the record says why it waits and since when, and the pass goes on by itself afterwards', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  const files = [l.he(l.a), l.he(l.b), ...l.eps];
  const before = files.map(x.stamp);
  const held: [() => void, string][] = [
    [() => (x.w.stopped = 'stopped'), 'stopped'],
    [() => (x.w.stopped = 'locked'), 'locked'],
    [() => ((x.w.stopped = null), (x.w.ready = false)), 'engines'],
  ];
  for (const [set, why] of held) {
    set();
    x.w.clock += 120_000;
    const since = x.w.clock;
    await m.go();
    x.w.clock += 120_000;
    await m.go();
    assert.deepEqual(files.map(x.stamp), before, why);
    assert.deepEqual(x.record().waiting, { why, since, seenAt: x.w.clock }, why);
    assert.equal(x.record().phase, 'running');
  }
  x.w.ready = true;
  await m.go();
  assert.equal(x.record().phase, 'idle');
  assert.equal(x.record().waiting, undefined);
  for (const p of files) assert.equal(x.read(p), WRAPPED);
});

test('a stop that begins in the middle of a pass (Stop everything, a library move) is seen at once: the file being written is left as it was, nothing more is written, and the pass waits', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  // The stop is stored while the pass writes its first file (far fewer than 20 files: no look at the gates in between).
  x.w.onTold = () => {
    if (x.w.told.length === 0) x.w.stopped = 'locked';
  };
  await m.go();
  x.w.onTold = null;
  // The file being written when the stop came is left too (asked again right before its rename), and its size taken back.
  for (const p of [l.he(l.a), l.he(l.b), ...l.eps]) assert.notEqual(x.read(p), WRAPPED, p);
  const r = x.record();
  assert.deepEqual([r.phase, r.waiting?.why], ['running', 'locked']);
  assert.deepEqual(x.w.told.map((t) => t.split(' ')[0] === 'NOT'), [false, true]);
  x.w.stopped = null;
  await m.go();
  assert.equal(x.record().phase, 'idle');
  for (const p of [l.he(l.a), l.he(l.b), ...l.eps]) assert.equal(x.read(p), WRAPPED, p);
});

test('the pass waits while somebody watches, and when that cannot be told; a viewing that begins in the middle stops it at its next look, and it goes on from there once nobody watches', async () => {
  const x = world();
  // Enough films for the pass to look at the gates more than once.
  const films = Array.from({ length: 45 }, (_, i) => x.film(100 + i, `Film ${String(i).padStart(2, '0')} (2020)`, { 'he.srt': PLAIN }));
  const he = (folder: string) => `${folder}/${path.posix.basename(folder)}.he.srt`;
  const m = x.machine();
  for (const answer of [true, null]) {
    x.w.watching = answer;
    await m.go();
    assert.equal(x.w.told.length, 0);
    assert.equal(x.record().waiting?.why, answer ? 'viewing' : 'unknown');
  }
  // Nobody watches; somebody starts a film while the pass is at work.
  x.w.watching = false;
  x.w.onTold = () => {
    if (x.w.told.length >= 5) x.w.watching = true;
  };
  await m.go();
  const r = x.record();
  assert.equal(r.phase, 'running');
  assert.equal(r.waiting?.why, 'viewing');
  assert.equal(r.done, 20);
  assert.equal(x.read(he(films[44])), PLAIN);
  x.w.onTold = null;
  x.w.watching = false;
  await m.go();
  assert.deepEqual([x.record().phase, x.record().done, x.record().counts.changed], ['idle', 45, 45]);
  // Carried on, not begun again: each file was written once.
  assert.equal(x.w.told.length, 45);
});

test('files on a disk that is away are counted as away, never as done, and nothing is made in the disk’s place; when the disk is back a pass starts by itself and marks them', async () => {
  const x = world();
  const l = library(x);
  x.w.away.add('/data/TV');
  const before = l.eps.map(x.stamp);
  const m = x.machine();
  await m.go();
  const r = x.record();
  assert.deepEqual([r.phase, some(r.counts)], ['idle', { changed: 2, alreadyRight: 1, diskAway: 3 }]);
  assert.deepEqual(l.eps.map(x.stamp), before);
  assert.deepEqual(r.awayFolders, ['/data/TV/Made Up Harbour/Season 01']);
  // Still away: no pass. (An hour on.)
  x.w.clock += 3_600_000;
  await m.go();
  assert.equal(x.record().started, r.started);
  x.w.away.clear();
  await m.go();
  const back = x.record();
  assert.deepEqual([back.phase, back.why, some(back.counts), back.awayFolders], ['idle', 'disk', { changed: 3, alreadyRight: 3 }, undefined]);
  for (const p of l.eps) assert.equal(x.read(p), WRAPPED);
});

test('a file whose timing step or re-time is out is not written by the pass: it is counted for later, its folder is owed, and it is taken off the list only after the round that marked it', async () => {
  const x = world();
  const l = library(x);
  x.w.acts.add(l.he(l.a));
  const before = x.stamp(l.he(l.a));
  const m = x.machine();
  await m.go();
  assert.equal(x.stamp(l.he(l.a)), before);
  assert.deepEqual(some(x.record().counts), { changed: 4, alreadyRight: 1, later: 1 });
  assert.deepEqual(x.record().owed.map((o) => `${o.kind} ${o.folder} ${o.at}`), [`movie ${l.a} ${x.w.clock}`]);
  // Still out at the next round: still not written, still owed.
  await m.go();
  assert.equal(x.stamp(l.he(l.a)), before);
  assert.equal(x.record().owed.length, 1);
  x.w.acts.clear();
  // While its tidy is under way the folder is still on the list (a restart there loses nothing).
  let owedDuring = -1;
  x.w.onTold = () => (owedDuring = x.record().owed.length);
  await m.go();
  assert.equal(owedDuring, 1);
  assert.equal(x.read(l.he(l.a)), WRAPPED);
  assert.deepEqual(x.record().owed, []);
});

test('a file changed within the last minute is left for later by the pass and its folder is owed; a round after the minute marks it', async () => {
  const x = world();
  const l = library(x);
  // The engine wrote this file ten seconds ago.
  const fresh = new Date(x.w.clock - 10_000);
  fs.utimesSync(x.host(l.he(l.b)), fresh, fresh);
  const m = x.machine();
  await m.go();
  assert.equal(x.read(l.he(l.b)), OLDER);
  assert.deepEqual([x.record().counts.later, x.record().owed.map((o) => o.folder)], [1, [l.b]]);
  x.w.clock += 120_000;
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual(x.record().owed, []);
});

// ---- The engine's lists: one that is not what was expected has told nothing ----

/** The pass has not ended, says the list cannot be read, and wrote no first note; `untouched` were not written. */
const waitsForList = async (x: ReturnType<typeof world>, untouched: string[], what: string) => {
  const before = untouched.map((f) => x.stamp(f));
  const m = x.machine();
  await m.go();
  assert.deepEqual(untouched.map((f) => x.stamp(f)), before, what);
  const r = x.record();
  assert.deepEqual([r.phase, r.done, r.total, r.waiting?.why, r.lastWhole], ['running', 0, null, 'list', undefined], what);
  assert.equal(x.store.get(MARKS_FIRST_KEY), null, what);
  assert.equal(m.view().waiting, 'list', what);
  return m;
};

test('a list of films, of shows or of one show’s episodes that could not be read tells nothing of that half: none of its files is written, the pass does not end and says the list cannot be read, no first note is written; the other half is done meanwhile, and the next round ends the pass', async () => {
  for (const failing of ['/movies?', '/series?', '/episodes?seriesid']) {
    const x = world();
    const l = library(x);
    const films = [l.he(l.a), l.he(l.b)];
    x.w.failing = failing;
    const [unread, read] = failing === '/movies?' ? [films, l.eps] : [l.eps, films];
    const m = await waitsForList(x, unread, failing);
    // The half that was read is not kept waiting for the other.
    for (const p of read) assert.equal(x.read(p), WRAPPED, failing);
    x.w.failing = null;
    await m.go();
    assert.deepEqual([x.record().phase, x.record().waiting, x.record().lastWhole?.total], ['idle', undefined, 7], failing);
    assert.deepEqual(x.store.get(MARKS_FIRST_KEY), { at: x.w.clock, mode: 'wrap', total: 7 }, failing);
    for (const p of [...films, ...l.eps]) assert.equal(x.read(p), WRAPPED, failing);
    // Each file was written once, though the pass ran twice.
    assert.equal(x.w.told.length, 5, failing);
  }
});

test('a list that is not what a list looks like tells nothing either: an answer that is no list, an item that is no object, an item with no list of subtitles, a subtitle that is no object, a show with no number', async () => {
  const shapes: [string, 'films' | 'shows', (x: ReturnType<typeof world>) => void][] = [
    ['the films’ answer is a bare list', 'films', (x) => (x.answers.movies = () => x.w.movies)],
    ['the films’ data is an object', 'films', (x) => (x.answers.movies = () => ({ data: { 0: x.w.movies[0] } }))],
    ['the films’ answer is null', 'films', (x) => (x.answers.movies = () => null)],
    ['a film item is null', 'films', (x) => (x.answers.movies = () => ({ data: [...x.w.movies, null] }))],
    ['a film item is a string', 'films', (x) => (x.answers.movies = () => ({ data: ['Lumen Fall', ...x.w.movies] }))],
    ['film items without subtitles', 'films', (x) => (x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: undefined })) }))],
    ['a film’s subtitles is a string', 'films', (x) => (x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: 'he,en' })) }))],
    ['a subtitle is null', 'films', (x) => (x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: [null] })) }))],
    ['a subtitle with no language', 'films', (x) => (x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: [{ path: '/data/Movies/a/a.he.srt' }] })) }))],
    ['a subtitle whose path is a number', 'films', (x) => (x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: [{ code2: 'he', path: 7 }] })) }))],
    ['a show with no number', 'shows', (x) => (x.answers.series = () => ({ data: [{ title: 'Made Up Harbour' }] }))],
    ['a show item is null', 'shows', (x) => (x.answers.series = () => ({ data: [null] }))],
    ['episodes without subtitles', 'shows', (x) => (x.answers.episodes = () => ({ data: [{ sonarrEpisodeId: 41 }] }))],
    ['the episodes’ answer is a bare list', 'shows', (x) => (x.answers.episodes = () => [])],
  ];
  for (const [what, half, bend] of shapes) {
    const x = world();
    const l = library(x);
    bend(x);
    await waitsForList(x, half === 'films' ? [l.he(l.a), l.he(l.b)] : l.eps, what);
  }
});

test('each half is checked against its own engine: a list of films that is empty while the films’ engine holds films (or cannot say) is "not read", and so for the shows; both empty with engines that hold nothing is a library with no title, which ends quietly', async () => {
  // Films not listed yet, shows fine: the shows are done, the pass does not end, and no first note says "half".
  const x = world();
  const l = library(x);
  x.answers.movies = () => ({ data: [], total: 0 });
  for (const films of [3, null]) {
    x.w.titles = { films, shows: 1 };
    const m = await waitsForList(x, [l.he(l.a), l.he(l.b)], `films ${films}`);
    for (const p of l.eps) assert.equal(x.read(p), WRAPPED);
    assert.equal(m.view().last, null);
  }
  // The other way round.
  const y = world();
  const k = library(y);
  y.answers.series = () => ({ data: [], total: 0 });
  y.w.titles = { films: 3, shows: 1 };
  await waitsForList(y, k.eps, 'shows');
  assert.equal(y.read(k.he(k.a)), WRAPPED);
  // A library that truly has no show: the films are the whole of it.
  y.w.titles = { films: 3, shows: 0 };
  const m = y.machine();
  await m.go();
  assert.deepEqual([y.record().phase, y.record().lastWhole?.total, y.record().lastWhole?.films, y.record().lastWhole?.shows], ['idle', 4, 3, 0]);
  // Both lists empty: "not read" while either engine holds titles or cannot say; a new install with no title is a real 0.
  for (const titles of [{ films: 300, shows: 0 }, { films: 0, shows: 40 }, { films: null, shows: null }]) {
    const z = world();
    z.w.titles = titles;
    const n = z.machine();
    await n.go();
    assert.deepEqual([z.record().phase, z.record().waiting?.why, z.store.get(MARKS_FIRST_KEY)], ['running', 'list', null], JSON.stringify(titles));
  }
  const empty = world();
  empty.w.titles = { films: 0, shows: 0 };
  const e = empty.machine();
  await e.go();
  assert.deepEqual([empty.record().phase, empty.record().lastWhole?.total, empty.record().lastWhole?.titles], ['idle', 0, 0]);
});

test('titles listed with not one subtitle entry of any kind (an engine that has not looked at the disks yet), or entries of which none has a path (the field named otherwise), is "not read", not a library with no Hebrew file', async () => {
  const bare: [string, (m: object) => object][] = [
    ['every list of subtitles empty', (m) => ({ ...m, subtitles: [] })],
    ['no entry has a path', (m) => ({ ...m, subtitles: [{ code2: 'he', file: 'x.he.srt' }, { code2: 'en' }] })],
  ];
  for (const [what, shape] of bare) {
    const x = world();
    const l = library(x);
    x.answers.movies = () => ({ data: x.w.movies.map((m) => shape(m as object)) });
    x.answers.episodes = () => ({ data: [shape({ sonarrEpisodeId: 41 })] });
    await waitsForList(x, [l.he(l.a), l.he(l.b), ...l.eps], what);
  }
});

test('a library that truly has no Hebrew subtitle file ends quietly as 0 files, with how many films and shows were read: its lists are well-formed, with titles and subtitle entries, none of them Hebrew by code or by name', async () => {
  const x = world();
  const en = x.film(1, 'Lumen Fall (2026)', { 'en.srt': ENGLISH });
  x.series.push({ sonarrSeriesId: 4, title: 'Made Up Harbour' });
  x.episodes.set(4, [{ sonarrEpisodeId: 41, subtitles: [{ code2: 'en', path: null }] }]);
  const before = x.stamp(`${en}/Lumen Fall (2026).en.srt`);
  const m = x.machine();
  await m.go();
  const last = x.record().lastWhole!;
  assert.deepEqual([x.record().phase, last.total, last.films, last.shows, last.byName, x.record().waiting], ['idle', 0, 1, 1, undefined, undefined]);
  assert.equal(x.stamp(`${en}/Lumen Fall (2026).en.srt`), before);
  assert.deepEqual(m.view().last, { at: x.w.clock, listed: 0, files: 0, skipped: 0, away: 0, failed: 0, later: 0 });
  assert.deepEqual(x.store.get(MARKS_FIRST_KEY), { at: x.w.clock, mode: 'wrap', total: 0 });
});

test('the language code of Hebrew is read whatever its case and spelling (HE, heb, iw); when the lists give no file a Hebrew code and yet name files with a Hebrew name, those files are taken by their name, the pass says so, and no file is noted as another language', async () => {
  for (const code of ['HE', 'heb', 'iw', 'he-IL']) {
    const x = world();
    const l = library(x);
    x.answers.movies = () => ({ data: x.w.movies.map((m) => ({ ...(m as object), subtitles: (m as { subtitles: Sub[] }).subtitles.map((s) => (s.code2 === 'he' ? { ...s, code2: code } : s)) })) });
    const m = x.machine();
    await m.go();
    assert.equal(x.read(l.he(l.a)), WRAPPED, code);
    assert.equal(x.record().lastWhole?.byName, undefined, code);
  }
  // The engine spells Hebrew in a way nobody foresaw: every file is listed, none as Hebrew.
  const x = world();
  const l = library(x);
  const odd = (items: unknown[]) => items.map((m) => ({ ...(m as object), subtitles: (m as { subtitles: Sub[] }).subtitles.map((s) => (s.code2 === 'he' ? { ...s, code2: 'hbr' } : s)) }));
  x.answers.movies = () => ({ data: odd(x.w.movies) });
  x.answers.episodes = () => ({ data: odd(x.w.episodes.get(4)!) });
  const en = x.stamp(`${l.a}/Lumen Fall (2026).en.srt`);
  const m = x.machine();
  await m.go();
  for (const p of [l.he(l.a), l.he(l.b), ...l.eps]) assert.equal(x.read(p), WRAPPED, p);
  assert.equal(x.stamp(`${l.a}/Lumen Fall (2026).en.srt`), en);
  assert.deepEqual([x.record().phase, x.record().lastWhole?.total, x.record().lastWhole?.byName], ['idle', 7, 7]);
  // And the folder's pass still goes by the name there: such a list is no witness for "another language".
  x.put(l.he(l.b), PLAIN);
  x.w.clock += 120_000;
  assert.equal(await m.fixAndScan('movie', l.b), 'done');
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('an old encoding, an unusual file and a file with no Hebrew line are left as they are and counted apart; only files that hold Hebrew lines and are right count as marked', async () => {
  const x = world();
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': Buffer.concat([Buffer.from(`1\n${T1}\n`), Buffer.from([0xf9, 0xec, 0xe5, 0xed, 0x2e, 0x0a])]) });
  const b = x.film(2, 'Quiet Harbour (2025)', { 'he.srt': `1\r${T1}\rשלום.\r` });
  x.film(3, 'Paper Kites (2024)', { 'he.srt': PLAIN });
  // Listed as Hebrew, and holding no Hebrew line: an English text, and a file emptied for a translation.
  const c = x.film(4, 'Salt Marsh (2023)', { 'he.srt': ENGLISH, 'he.forced.srt': '' });
  const left = [`${a}/Lumen Fall (2026).he.srt`, `${b}/Quiet Harbour (2025).he.srt`, `${c}/Salt Marsh (2023).he.srt`, `${c}/Salt Marsh (2023).he.forced.srt`];
  const before = left.map(x.stamp);
  const m = x.machine();
  await m.go();
  assert.deepEqual(left.map(x.stamp), before);
  assert.deepEqual(some(x.record().counts), { changed: 1, noHebrew: 2, skippedNotUtf8: 1, skippedOdd: 1 });
  assert.deepEqual(m.view().last, { at: x.w.clock, listed: 5, files: 1, skipped: 2, away: 0, failed: 0, later: 0 });
  // The next day none of them is read again, and the counts are the same.
  x.w.clock += DAILY_MS;
  await m.go();
  assert.deepEqual(some(x.record().counts), { alreadyRight: 1, noHebrew: 2, skippedNotUtf8: 1, skippedOdd: 1 });
});

// ---- The guard: only a library disk's own Movies or TV folder ----

test('a path the engine lists that is not in the library is not read, not written and not scanned, and is counted as outside: under the downloads folder, out by "..", in the library’s top folder, beside Movies and TV, outside every disk', async () => {
  const x = world();
  const l = library(x);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-marks-outside-'));
  const strays = ['/data/.downloads/Some.Torrent/Some.Torrent.he.srt', '/data/Movies/../.downloads/T2/T2.he.srt', '/data/Movies/.downloads/h.he.srt', '/data/x.he.srt', '/data/Organize/o/o.he.srt', '/data//Movies/d/d.he.srt'];
  for (const p of strays) x.put(p.replace('/Movies/..', '').replace('//', '/'), PLAIN);
  fs.writeFileSync(path.join(outside, 'e.he.srt'), PLAIN);
  const hosts = [...strays.map((p) => x.host(p.replace('/Movies/..', '').replace('//', '/'))), path.join(outside, 'e.he.srt')];
  const before = hosts.map((h) => `${fs.statSync(h).mtimeMs} ${fs.readFileSync(h, 'utf8')}`);
  x.w.movies.push({ radarrId: 99, subtitles: [...strays, path.join(outside, 'e.he.srt')].map((p) => ({ code2: 'he', path: p })) });
  const m = x.machine();
  await m.go();
  assert.deepEqual(hosts.map((h) => `${fs.statSync(h).mtimeMs} ${fs.readFileSync(h, 'utf8')}`), before);
  assert.equal(x.record().counts.outside, 7);
  assert.equal(x.record().counts.changed, 5);
  for (const f of x.w.plex) assert.ok(f.startsWith(path.join(x.w.lib, 'Movies')) || f.startsWith(path.join(x.w.lib, 'TV')), f);
  for (const p of [l.he(l.a), ...l.eps]) assert.equal(x.read(p), WRAPPED);
});

test('a row of the engine’s history that names a seeded torrent’s folder moves nothing there: the torrent’s own subtitle file stays byte for byte, Plex is not asked, and the stray path is counted', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.w.plex.length = 0;
  // The torrent's own file, named by the release as a Hebrew subtitle; and a library file that shares its bytes.
  const seeded = '/data/.downloads/Some.Film.2020.1080p/Some.Film.2020.1080p.heb.srt';
  x.put(seeded, OLDER);
  const linked = '/data/Movies/Some Film (2020)/Some Film (2020).he.srt';
  fs.mkdirSync(path.dirname(x.host(linked)), { recursive: true });
  fs.linkSync(x.host(seeded), x.host(linked));
  const before = x.stamp(seeded);
  x.w.history.movie.push({ action: 1, subtitles_path: seeded }, { action: 1, subtitles_path: '/data/Movies/../.downloads/Some.Film.2020.1080p/x.heb.srt' }, { action: 1, subtitles_path: linked });
  await m.sweep();
  assert.equal(x.stamp(seeded), before);
  assert.equal(fs.statSync(x.host(seeded)).mtimeMs, Number(before.split(' ')[0]));
  // The library's own copy was marked, as a new file: the torrent's bytes are no longer shared with it, and unchanged.
  assert.equal(x.read(linked), WRAPPED);
  assert.equal(x.read(seeded), OLDER);
  assert.deepEqual(x.w.asked, [path.dirname(x.host(linked))]);
  assert.equal(x.record().outsideSeen?.n, 2);
  // And the folder pass any writer may ask for: the same refusal.
  assert.equal(await m.fixAndScan('movie', path.posix.dirname(seeded)), 'outside');
  assert.equal(x.stamp(seeded), before);
  assert.equal(x.record().outsideSeen?.n, 3);
});

test('a day after a whole pass ended the next one starts by itself, and not before', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  const first = x.record().started;
  // The engine puts a file without marks in a title's place, and its history no longer shows it.
  x.put(l.he(l.b), PLAIN);
  x.w.clock += DAILY_MS - 60_000;
  await m.go();
  assert.equal(x.record().started, first);
  assert.equal(x.read(l.he(l.b)), PLAIN);
  x.w.clock += 60_000;
  await m.go();
  assert.deepEqual([x.record().why, x.record().phase, x.record().counts.changed], ['daily', 'idle', 1]);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('a subtitle the engine replaced by itself (an upgrade, a re-time, a download) gets its marks back at the next sweep and its folder is scanned once; a folder with nothing changed is not read and not scanned, and the gates are asked once for the whole sweep', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  // The engine's own work since: an upgrade of one film's file (action 3), a re-time of an episode's (action 5), and a
  // row of a film nothing changed in. Not only translations (action 6).
  x.put(l.he(l.a), PLAIN);
  x.put(l.eps[1], PLAIN);
  x.w.history.movie.push({ action: 3, subtitles_path: l.he(l.a) }, { action: 1, subtitles_path: l.he(l.c) }, { action: 2, subtitles_path: null });
  x.w.history.tv.push({ action: 5, subtitles_path: l.eps[1] }, { action: 5, subtitles_path: l.eps[1] });
  let gates = 0;
  const watching = x.w.watching;
  Object.defineProperty(x.w, 'watching', { get: () => (gates++, watching), configurable: true });
  await m.sweep();
  Object.defineProperty(x.w, 'watching', { value: watching, writable: true, configurable: true });
  assert.equal(x.read(l.he(l.a)), WRAPPED);
  assert.equal(x.read(l.eps[1]), WRAPPED);
  assert.deepEqual(x.w.asked.sort(), [x.host(l.a), path.dirname(x.host(l.eps[1]))].sort());
  assert.equal(gates, 1);
  // The next sweep reads the same rows and writes nothing (a file written a moment ago is left alone anyway).
  x.w.clock += 30 * 60_000;
  const after = [l.he(l.a), l.eps[1]].map(x.stamp);
  await m.sweep();
  assert.deepEqual([l.he(l.a), l.eps[1]].map(x.stamp), after);
  assert.equal(x.w.asked.length, 2);
  // No log line of it names a folder or a title.
  assert.doesNotMatch(x.w.logs.join('\n'), /Lumen|Harbour|Kites|\/data|ch-marks/);
});

test('a folder tidied after a download while somebody watches: no file is rewritten under the viewing, Plex is still asked to scan, and the round after the viewing marks the file', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  // A new subtitle downloaded through CineHarbor while a film plays.
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  assert.equal(await m.fixAndScan('movie', l.b), 'held');
  assert.equal(x.read(l.he(l.b)), PLAIN);
  assert.deepEqual(x.w.asked, [x.host(l.b)]);
  assert.deepEqual(x.record().owed.map((o) => o.folder), [l.b]);
  await m.go();
  assert.equal(x.read(l.he(l.b)), PLAIN);
  assert.equal(x.record().owed.length, 1);
  x.w.watching = false;
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual(x.record().owed, []);
});

test('folders handed over by Organize go on the same dated list as every folder owed, bounded at 200, and the round tidies them one after the other', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.a), PLAIN);
  x.put(l.eps[0], PLAIN);
  // Organize's hand-over: written down, nothing tidied at that moment.
  m.owe('movie', l.a);
  m.owe('tv', path.posix.dirname(l.eps[0]));
  m.owe('movie', l.a);
  assert.deepEqual(x.record().owed.map((o) => `${o.kind} ${o.folder} ${o.at}`), [`movie ${l.a} ${x.w.clock}`, `tv ${path.posix.dirname(l.eps[0])} ${x.w.clock}`]);
  assert.equal(x.read(l.he(l.a)), PLAIN);
  await m.go();
  assert.deepEqual([x.read(l.he(l.a)), x.read(l.eps[0]), x.record().owed], [WRAPPED, WRAPPED, []]);
  // Bounded: the 201st pushes the oldest out. Dated: one not tidied within a week is let go of.
  x.w.watching = true;
  for (let i = 0; i < 205; i++) m.owe('movie', `/data/Movies/Film ${i}`);
  assert.equal(x.record().owed.length, 200);
  assert.equal(x.record().owed[0].folder, '/data/Movies/Film 5');
  x.w.clock += 7 * 24 * 3600_000 + 1;
  await m.go();
  assert.deepEqual(x.record().owed, []);
});

test('with the marks switched off, a new translated file (the translator’s own marks around each cue) is cleared of them by the folder’s pass, and gets none', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  m.setMode('off');
  await m.go();
  x.put(l.he(l.b), `1\n${T1}\n${RLE}שלום לכולם.\nמה קרה?${PDF}\n`);
  assert.equal(await m.fixAndScan('movie', l.b), 'done');
  assert.equal(x.read(l.he(l.b)), PLAIN);
});

test('a file the engine’s list names as English is left alone by a folder’s pass, though its name ends like a Hebrew file’s', async () => {
  const x = world();
  const folder = '/data/Movies/What Did He (2020)';
  x.put(`${folder}/What Did He.srt`, `1\n${T1}\n${RLM}Hello.${RLM}\n`);
  x.put(`${folder}/What Did He.he.srt`, PLAIN);
  x.w.movies.push({ radarrId: 5, subtitles: [{ code2: 'en', path: `${folder}/What Did He.srt` }, { code2: 'he', path: `${folder}/What Did He.he.srt` }] });
  const m = x.machine();
  await m.go();
  const before = x.stamp(`${folder}/What Did He.srt`);
  x.w.clock += 120_000;
  assert.equal(await m.fixAndScan('movie', folder), 'done');
  assert.equal(x.stamp(`${folder}/What Did He.srt`), before);
  assert.equal(x.read(`${folder}/What Did He.he.srt`), WRAPPED);
});

test('a record that cannot be written stops nothing and writes no file: the intent comes first', async () => {
  const x = world();
  const l = library(x);
  const files = [l.he(l.a), l.he(l.b), ...l.eps];
  const before = files.map(x.stamp);
  x.w.onSet = (key) => {
    if (key === MARKS_KEY) throw new Error('database is locked');
  };
  const m = x.machine();
  await m.go();
  assert.deepEqual(files.map(x.stamp), before);
  assert.ok(x.w.logs.some((line) => /could not be written/.test(line)));
  assert.deepEqual(m.setMode('off'), { ok: false });
  x.w.onSet = null;
  // The mode was saved before the record failed: the next round takes it up.
  await m.go();
  assert.deepEqual([x.record().mode, x.record().phase], ['off', 'idle']);
});

test('what the Settings card is told: the mode, a pass with how far it is, why it waits, and after it the counts; the switch answers at once and refuses anything but the two modes', async () => {
  const x = world();
  library(x);
  const m = x.machine();
  const get = async () => (await m.app.inject({ method: 'GET', url: '/api/subtitles/marks' })).json();
  // Before the first round: the pass that is about to begin.
  assert.deepEqual(await get(), { mode: 'wrap', phase: 'running', done: 0, total: null, waiting: null, last: null });
  x.w.watching = true;
  await m.go();
  assert.deepEqual(await get(), { mode: 'wrap', phase: 'running', done: 0, total: null, waiting: 'viewing', last: null });
  // A waiting note nobody renewed for a quarter of an hour is not shown as the reason any more.
  x.w.clock += 16 * 60_000;
  assert.equal((await get()).waiting, null);
  x.w.watching = false;
  await m.go();
  assert.deepEqual(await get(), { mode: 'wrap', phase: 'idle', done: null, total: null, waiting: null, last: { at: x.w.clock, listed: 7, files: 6, skipped: 0, away: 0, failed: 0, later: 0 } });
  const bad = await m.app.inject({ method: 'POST', url: '/api/subtitles/marks', payload: { mode: 'isolate' } });
  assert.deepEqual([bad.statusCode, bad.json().error], [400, 'bad_mode']);
  x.w.watching = true;
  const off = await m.app.inject({ method: 'POST', url: '/api/subtitles/marks', payload: { mode: 'off' } });
  assert.equal(off.statusCode, 200);
  assert.deepEqual([off.json().ok, off.json().mode, off.json().phase, off.json().last], [true, 'off', 'running', null]);
  const twice = await m.app.inject({ method: 'POST', url: '/api/subtitles/marks', payload: { mode: 'off' } });
  assert.equal(twice.json().already, true);
  await m.app.close();
});

test('the owner switches the mode in the middle of a pass and the record of the new pass cannot be written just then: the running pass still stops at once (the setting no longer says its mode), and the next round begins the pass for the new mode', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  x.w.onTold = () => {
    if (x.w.told.length !== 1) return;
    // The switch: the mode is saved, the record's write fails this once.
    x.w.onSet = (key) => {
      if (key === MARKS_KEY) throw new Error('database is locked');
    };
    assert.deepEqual(m.setMode('off'), { ok: false });
    x.w.onSet = null;
    assert.equal(x.store.get(MARKS_MODE_KEY), 'off');
  };
  await m.round();
  x.w.onTold = null;
  // Nothing more was written for the old mode after the switch: the file being written then, and no other.
  assert.equal(x.w.told.filter((t) => t.endsWith(` ${Buffer.byteLength(WRAPPED)}`)).length, 2);
  for (const p of l.eps) assert.equal(x.read(p), PLAIN, p);
  await m.go();
  assert.deepEqual([x.record().mode, x.record().phase], ['off', 'idle']);
  for (const p of [l.he(l.a), l.he(l.b), l.he(l.c), ...l.eps]) assert.equal(x.read(p), PLAIN, p);
});

test('a stop that begins while a file is being read is seen right before its write: the file is left as it is, no write is announced, and the pass waits', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  // The stop is stored after the pass decided to look at the second film's file (its disk was just asked about).
  x.w.onThere = (folder) => {
    if (folder === l.b) x.w.stopped = 'stopped';
  };
  await m.round();
  x.w.onThere = null;
  assert.equal(x.read(l.he(l.b)), OLDER);
  assert.equal(x.w.told.length, 1);
  assert.deepEqual([x.record().phase, x.record().waiting?.why], ['running', 'stopped']);
});

// ---- Pass 3 ----

test('a title’s folder that is a link out of the library (into the downloads folder) is not read, not written and counted as outside; a link that stays inside the library is tidied like any folder', async () => {
  const x = world();
  const l = library(x);
  // A seeded torrent's folder, and a "title" under Movies that is only a link to it.
  const seeded = '/data/.downloads/Some.Film.2020/Some Film (2020).he.srt';
  x.put(seeded, OLDER);
  fs.symlinkSync(path.dirname(x.host(seeded)), x.host('/data/Movies/Some Film (2020)'));
  // And a link from one place in the library to another.
  fs.symlinkSync(x.host(l.b), x.host('/data/Movies/Quiet Harbour'));
  x.w.movies.push({ radarrId: 50, subtitles: [{ code2: 'he', path: '/data/Movies/Some Film (2020)/Some Film (2020).he.srt' }] }, { radarrId: 51, subtitles: [{ code2: 'he', path: '/data/Movies/Quiet Harbour/Quiet Harbour (2025).he.srt' }] });
  const before = x.stamp(seeded);
  const m = x.machine();
  await m.go();
  assert.equal(x.stamp(seeded), before);
  assert.equal(x.record().counts.outside, 1);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  for (const f of x.w.plex) assert.ok(!f.includes('Some Film'), f);
  // The folder pass any writer may ask for, and the sweep: the same refusal.
  assert.equal(await m.fixAndScan('movie', '/data/Movies/Some Film (2020)'), 'outside');
  x.w.history.movie.push({ action: 1, subtitles_path: '/data/Movies/Some Film (2020)/Some Film (2020).he.srt' });
  await m.sweep();
  assert.equal(x.stamp(seeded), before);
  assert.deepEqual(x.w.asked, []);
  assert.equal(x.record().outsideSeen?.n, 2);
});

test('a title and a file whose names begin with a dot are marked like any other', async () => {
  const x = world();
  const p = x.episode(9, 90, '.hack', 1, PLAIN);
  const m = x.machine();
  await m.go();
  assert.equal(x.read(p), WRAPPED);
  assert.deepEqual(some(x.record().counts), { changed: 1 });
  x.put(p, PLAIN);
  x.w.clock += 120_000;
  assert.equal(await m.fixAndScan('tv', path.posix.dirname(p)), 'done');
  assert.equal(x.read(p), WRAPPED);
});

test('a disk that is there and does not answer: after two looks in a row that took too long, the rest of its files are not looked at in this pass and are counted for later; nothing is written after the limit', async () => {
  const x = world();
  const big = `1\n${T1}\n${'שלום לכולם.\n'.repeat(150_000)}`;
  const films = Array.from({ length: 8 }, (_, i) => x.film(100 + i, `Film ${i} (2020)`, { 'he.srt': big }));
  const he = (folder: string) => `${folder}/${path.posix.basename(folder)}.he.srt`;
  const before = films.map((f) => x.stamp(he(f)));
  // One millisecond a file: reading a file this big takes far longer.
  x.w.fileLimitMs = 1;
  const m = x.machine();
  await m.go();
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(films.map((f) => x.stamp(he(f))), before);
  // The pass did not end as a whole one: it waits for the disk, and says so.
  assert.deepEqual([x.record().phase, x.record().waiting?.why, x.record().lastWhole, m.view().waiting], ['running', 'disk', undefined, 'disk']);
  // Two looks ran out of time (a file's, or its folder's); the other files were left without a look.
  assert.ok(m.stats().read <= 2, `${m.stats().read} files looked into`);
  // Whatever was told of a write that did not happen was taken back.
  assert.equal(x.w.told.filter((t) => !t.startsWith('NOT ')).length, x.w.told.filter((t) => t.startsWith('NOT ')).length);
  // With time enough, the very next round does them all (not tomorrow's pass).
  x.w.fileLimitMs = undefined;
  x.w.clock += 120_000;
  const again = x.machine();
  await again.go();
  assert.deepEqual([x.record().phase, x.record().waiting, x.record().counts.changed + x.record().counts.alreadyRight], ['idle', undefined, 8]);
  for (const f of films) assert.ok(x.read(he(f)).startsWith(`1\n${T1}\n${RLE}`), f);
  // (Big files: the made-up library is taken away again, the build machine's disk is small.)
  fs.rmSync(x.w.lib, { recursive: true, force: true });
});

test('a file whose time changed is read again, also when its size is the same: what the engine put there is judged anew and made right', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  const reads = m.stats().read;
  // Another text of the very same size, and a newer time (as any writer leaves it).
  const size = fs.statSync(x.host(l.he(l.b))).size;
  const other = `1\n${T1}\n${RLE}שלומ לכולם.\n${PDF}${RLE}מה קרה?${PDF}\n`;
  assert.equal(Buffer.byteLength(other), size);
  x.put(l.he(l.b), other);
  x.w.clock += DAILY_MS;
  await m.go();
  assert.equal(m.stats().read, reads + 1);
  assert.equal(x.read(l.he(l.b)), WRAPPED.replace('שלום', 'שלומ'));
});

test('past its limit the memory of what was judged still helps: what it holds is not dropped for what comes next, so each day only the files it has no room for are read again, not every file', async () => {
  const x = world();
  Array.from({ length: 400 }, (_, i) => x.film(1000 + i, `Film ${String(i).padStart(3, '0')} (2020)`, { 'he.srt': WRAPPED }));
  x.w.knownMax = 100;
  const m = x.machine();
  await m.go();
  assert.equal(m.stats().read, 400);
  for (const day of [1, 2, 3]) {
    const before = m.stats().read;
    x.w.clock += DAILY_MS;
    await m.go();
    assert.equal(m.stats().read - before, 300, `day ${day}`);
    assert.equal(x.record().counts.alreadyRight, 400);
  }
  assert.equal(Object.keys(x.store.get<object>(MARKS_FILES_KEY)!).length, 100);
  // A title that left the library makes room after a pass has gone by without it.
  x.w.movies.shift();
  for (let i = 0; i < 3; i++) {
    x.w.clock += DAILY_MS;
    await m.go();
  }
  const before = m.stats().read;
  x.w.clock += DAILY_MS;
  await m.go();
  assert.equal(m.stats().read - before, 299);
});

test('a verdict of another rule is no verdict: when the rule’s number in an entry is not the rule’s number now, the file is read again', async () => {
  const x = world();
  library(x);
  const m = x.machine();
  await m.go();
  // The stored memory as an older rule left it.
  const stored = x.store.get<Record<string, [number, number, string, string]>>(MARKS_FILES_KEY)!;
  assert.ok(Object.values(stored).every((v) => /^[wo]\d+$/.test(v[2])));
  x.store.set(MARKS_FILES_KEY, Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, [v[0], v[1], 'w0', v[3]]])));
  x.w.clock += DAILY_MS;
  const again = x.machine();
  await again.go();
  assert.equal(again.stats().read, 6);
  assert.deepEqual(some(x.record().counts), { alreadyRight: 6 });
});

test('the sweep does not read a folder whose Hebrew files are all as they were when judged', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.w.history.movie.push({ action: 1, subtitles_path: l.he(l.a) }, { action: 1, subtitles_path: l.he(l.c) });
  x.w.history.tv.push({ action: 1, subtitles_path: l.eps[0] });
  x.w.clock += 30 * 60_000;
  const reads = m.stats().read;
  await m.sweep();
  assert.equal(m.stats().read, reads);
  assert.deepEqual(x.w.asked, []);
});

test('folders that no Plex library covers are dropped from the line of scans and counted; the line’s entries are dated', async () => {
  const x = world();
  library(x);
  x.w.watching = false;
  x.w.scanAnswer = 'failed';
  const m = x.machine();
  await m.go();
  const line = x.store.get<{ kind: string; folder: string; at: number }[]>(MARKS_SCANS_KEY)!;
  assert.deepEqual(line.map((s) => s.at), [x.w.clock, x.w.clock, x.w.clock]);
  x.w.scanAnswer = 'none';
  x.w.clock += 120_000;
  await m.go();
  assert.deepEqual([m.scansWaiting(), x.record().scansDropped], [0, { n: 3, at: x.w.clock }]);
});

// ---- The last pass ----

test('the saved place of a pass belongs to the list it was made under: a pass of the shows alone that a viewing cut, then the films’ list comes back — the pass begins at the top and every film is marked in it', async () => {
  const x = world();
  const films = Array.from({ length: 30 }, (_, i) => x.film(100 + i, `Film ${String(i).padStart(2, '0')} (2020)`, { 'he.srt': PLAIN }));
  const eps: string[] = [];
  for (let s = 0; s < 6; s++) for (let n = 1; n <= 9; n++) eps.push(x.episode(10 + s, s * 10 + n, `Show ${s}`, n, PLAIN));
  const he = (folder: string) => `${folder}/${path.posix.basename(folder)}.he.srt`;
  // The films' list is empty while the films' engine holds 30 films: that half has told nothing.
  x.answers.movies = () => ({ data: [], total: 0 });
  x.w.titles = { films: 30, shows: 6 };
  const m = x.machine();
  // A viewing begins while the shows are being done.
  x.w.onTold = () => {
    if (x.w.told.length >= 25) x.w.watching = true;
  };
  await m.go();
  x.w.onTold = null;
  const cut = x.record();
  assert.deepEqual([cut.phase, cut.waiting?.why, cut.halves], ['running', 'viewing', 's']);
  assert.ok(cut.cursor && cut.cursor.startsWith('/data/TV/') && cut.done > 0 && cut.done < 54);
  // The viewing ends, and the films' list is read now.
  x.w.watching = false;
  x.answers.movies = () => ({ data: x.w.movies, total: 30 });
  x.w.clock += 120_000;
  await m.go();
  const r = x.record();
  assert.deepEqual([r.phase, r.lastWhole?.total, r.halves], ['idle', 84, 'fs']);
  for (const f of films) assert.equal(x.read(he(f)), WRAPPED, f);
  for (const p of eps) assert.equal(x.read(p), WRAPPED, p);
  // The whole pass's counts add up to its list, and no file was written twice.
  assert.equal(Object.values(r.counts).reduce((a, n) => a + n, 0), 84);
  assert.equal(x.w.told.length, 84);
  assert.deepEqual(x.store.get(MARKS_FIRST_KEY), { at: x.w.clock, mode: 'wrap', total: 84 });
});

test('a disk that sleeps is woken first and waited for: one look at its library folder before its first file, given its own long limit, and then every file is done in that same pass', async () => {
  const x = world();
  const l = library(x);
  const woke: string[] = [];
  // The disk takes 300 ms to wake: far more than a file's limit here (50 ms), well inside the wake's own.
  x.w.fileLimitMs = 50;
  x.w.wakeLimitMs = 5_000;
  x.w.wake = async (root) => {
    woke.push(root);
    await new Promise((r) => setTimeout(r, 300));
  };
  const m = x.machine();
  await m.go();
  assert.deepEqual(woke, [x.w.lib]);
  assert.deepEqual([x.record().phase, some(x.record().counts)], ['idle', { changed: 5, alreadyRight: 1 }]);
  for (const p of [l.he(l.a), l.he(l.b), ...l.eps]) assert.equal(x.read(p), WRAPPED);
});

test('a disk that does not answer its wake in time is left for this round without a look at any file; the pass does not end, says a disk is not answering, and is tried again: at every round for ten minutes, then once in half an hour', async () => {
  const x = world();
  const l = library(x);
  const files = [l.he(l.a), l.he(l.b), ...l.eps];
  const before = files.map(x.stamp);
  let awake = false;
  let wakes = 0;
  x.w.wakeLimitMs = 30;
  x.w.wake = () => (wakes++, awake ? Promise.resolve() : new Promise(() => {}));
  const m = x.machine();
  await m.go();
  assert.deepEqual(files.map(x.stamp), before);
  assert.equal(m.stats().read, 0);
  const since = x.w.clock;
  assert.deepEqual([x.record().phase, x.record().waiting, x.record().lastWhole, m.view().waiting], ['running', { why: 'disk', since, seenAt: since }, undefined, 'disk']);
  // The next rounds try again, every two minutes, for ten minutes.
  for (let i = 1; i <= 5; i++) {
    x.w.clock += 120_000;
    await m.go();
    assert.equal(wakes, 1 + i);
  }
  assert.equal(x.record().waiting?.since, since);
  // After that a round does not try (the disk is not asked), until half an hour has passed since the last try.
  x.w.clock += 120_000;
  await m.go();
  x.w.clock += 120_000;
  await m.go();
  assert.equal(wakes, 6);
  assert.deepEqual([x.record().waiting?.why, x.record().waiting?.seenAt], ['disk', x.w.clock]);
  x.w.clock += 30 * 60_000;
  await m.go();
  assert.equal(wakes, 7);
  // The disk answers at last: that round does every file, and the pass ends as a whole one.
  awake = true;
  x.w.clock += 30 * 60_000;
  await m.go();
  assert.deepEqual([x.record().phase, x.record().waiting, some(x.record().counts)], ['idle', undefined, { changed: 5, alreadyRight: 1 }]);
  for (const p of files) assert.equal(x.read(p), WRAPPED);
});

// ---- After release: a new file is marked within minutes, whichever way it came ----

test('opening a title’s subtitles gets its folder looked at: a Hebrew file that nothing had marked is marked by the round that follows, one folder at a time, and counted under that trigger', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  // A Hebrew file appeared with no word to Core (a translation the record calls failed, a file put there by hand).
  x.put(l.he(l.b), PLAIN);
  m.look('movie', l.b);
  // Answered at once: written down, with why.
  assert.deepEqual(x.record().owed.map((o) => `${o.kind} ${o.folder} ${o.why}`), [`movie ${l.b} window`]);
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual(x.record().owed, []);
  assert.equal(x.record().marked?.window, 1);
  // A folder whose files are all as judged costs no read and no write, and Plex is not asked.
  const [reads, asked] = [m.stats().read, x.w.asked.length];
  m.look('movie', l.b);
  await m.go();
  assert.deepEqual([m.stats().read, x.w.asked.length, x.record().owed], [reads, asked, []]);
  // A folder outside the library is not even written down.
  m.look('movie', '/data/.downloads/Some.Torrent');
  assert.deepEqual(x.record().owed, []);
});

test('the look after a window is held like every tidy: while somebody watches the folder stays owed, and it is marked once nobody does', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  m.look('movie', l.b);
  await m.go();
  assert.equal(x.read(l.he(l.b)), PLAIN);
  assert.equal(x.record().owed.length, 1);
  x.w.watching = false;
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('every trigger’s files are counted apart: a whole pass, a writer’s folder pass, the sweep, Organize’s hand-over', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  assert.deepEqual(x.record().marked, { pass: 5 });
  x.put(l.he(l.a), PLAIN);
  await m.fixAndScan('movie', l.a);
  x.put(l.he(l.b), PLAIN);
  x.w.history.movie.push({ action: 1, subtitles_path: l.he(l.b) });
  await m.sweep();
  x.put(l.eps[0], PLAIN);
  m.owe('tv', path.posix.dirname(l.eps[0]), 'organize');
  await m.go();
  assert.deepEqual(x.record().marked, { pass: 5, writer: 1, sweep: 1, organize: 1 });
});

test('a sweep goes to the disk only for rows of the engine’s history it has not seen: with nothing new, no folder is looked at; a new row brings its folder, and a folder that was held is looked at again', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.w.history.movie.push({ action: 1, subtitles_path: l.he(l.a) }, { action: 1, subtitles_path: l.he(l.c) });
  let looks = 0;
  x.w.onThere = () => void looks++;
  await m.sweep();
  assert.ok(looks > 0);
  looks = 0;
  await m.sweep();
  await m.sweep();
  assert.equal(looks, 0);
  // A new row (the engine replaced a file): that folder, and no other.
  x.put(l.he(l.b), PLAIN);
  x.w.history.movie.unshift({ action: 3, subtitles_path: l.he(l.b) });
  const seen: string[] = [];
  x.w.onThere = (f) => void seen.push(f);
  await m.sweep();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual([...new Set(seen)], [l.b]);
  // A row whose sweep found a gate closed is not "seen": the next sweep comes back to it.
  x.put(l.eps[0], PLAIN);
  x.w.history.tv.push({ action: 3, subtitles_path: l.eps[0] });
  x.w.watching = true;
  await m.sweep();
  x.w.watching = false;
  await m.sweep();
  assert.equal(x.read(l.eps[0]), WRAPPED);
});

test('the sweep hands each history page it read to the count of downloads per site, and a page it could not read is handed to nobody', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.w.history.movie.push({ action: 1, subtitles_path: l.he(l.a) });
  await m.sweep();
  assert.deepEqual(x.w.handed, ['movie 1', 'tv 0']);
  x.w.handed.length = 0;
  x.w.failing = '/episodes/history';
  await m.sweep();
  assert.deepEqual(x.w.handed, ['movie 1']);
});

test('two folder passes asked for one folder at the same moment (a writer and the window) run one after the other: the file is written once', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.b), PLAIN);
  const told = x.w.told.length;
  await Promise.all([m.fixAndScan('movie', l.b), m.fixAndScan('movie', l.b), m.fixAndScan('movie', l.b)]);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.equal(x.w.told.length, told + 1);
});

// Pass 2 (the independent check of 17 November 2026).
test('an owed folder whose disk is away stays owed: it is not taken off the list as done, and its file is marked once the disk is back', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  m.look('movie', l.b);
  await m.go();
  x.w.watching = false;
  // The disk drops off before the round that would have marked it.
  x.w.away.add('/data/Movies');
  await m.go();
  await m.go();
  assert.deepEqual(x.record().owed.map((o) => o.folder), [l.b]);
  x.w.away.clear();
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  assert.deepEqual(x.record().owed, []);
});

test('a row of the engine’s history found while its folder’s disk is away is not "seen": the sweep comes back to it when the disk is there', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.b), PLAIN);
  x.w.history.movie.push({ action: 3, subtitles_path: l.he(l.b) });
  x.w.away.add('/data/Movies');
  await m.sweep();
  x.w.away.clear();
  await m.sweep();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('a history row that carries only the engine’s "… minutes ago" time is the same row at the next sweep, whatever that text says by then: its folder is not looked at again', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  const row = { action: 1, subtitles_path: l.he(l.a), timestamp: '2 minutes ago' };
  x.w.history.movie.push(row as never);
  await m.sweep();
  let looks = 0;
  x.w.onThere = () => void looks++;
  (row as { timestamp: string }).timestamp = '7 minutes ago';
  await m.sweep();
  assert.equal(looks, 0);
});

test('after a restart of Core the engine’s history is not walked again as new: the rows an earlier run dealt with are remembered, and only a row new since brings its folder', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.w.history.movie.push({ action: 1, subtitles_path: l.he(l.a), parsed_timestamp: '11/17/26 02:00:00' } as never, { action: 1, subtitles_path: l.he(l.c), parsed_timestamp: '11/17/26 02:01:00' } as never);
  await m.sweep();
  // Core restarts.
  const m2 = x.machine();
  const seen: string[] = [];
  x.w.onThere = (f) => void seen.push(f);
  await m2.sweep();
  assert.deepEqual(seen, []);
  x.put(l.he(l.b), PLAIN);
  x.w.history.movie.unshift({ action: 3, subtitles_path: l.he(l.b), parsed_timestamp: '11/17/26 03:00:00' } as never);
  await m2.sweep();
  assert.deepEqual([...new Set(seen)], [l.b]);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
  // What is remembered is bounded, and holds no path.
  const kept = JSON.stringify([...x.w.mem.entries()].filter(([k]) => k === 'subtitles.marks.swept'));
  assert.doesNotMatch(kept, /data|Movies|srt/);
});

// 17 November 2026: a film's Hebrew subtitle, downloaded by the engine, and a viewing of ANOTHER title (or the same) a
// little later. Plex reads a subtitle file when a play starts: the playing title's own file is not rewritten during its
// viewing; every other folder is.
test('while a film plays, a Hebrew subtitle the engine downloads for another title is marked by the next sweep, and told to Plex; the playing film’s own Hebrew file is not rewritten until its viewing ends', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.a), PLAIN);
  x.put(l.he(l.b), PLAIN);
  x.w.plex.length = 0;
  x.w.asked.length = 0;
  x.w.watching = true;
  x.w.playing = [x.host(`${l.a}/Lumen Fall (2026).mkv`)];
  x.w.history.movie.unshift({ action: 1, subtitles_path: l.he(l.b) }, { action: 1, subtitles_path: l.he(l.a) });
  x.w.clock += 120_000;
  await m.sweep();
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED, 'another title’s file waited for the viewing');
  assert.equal(x.read(l.he(l.a)), PLAIN, 'the playing film’s own file was rewritten during its viewing');
  assert.ok([...x.w.plex, ...x.w.asked].includes(x.host(l.b)), 'Plex was not told of the other title’s file');
  assert.ok(![...x.w.plex, ...x.w.asked].includes(x.host(l.a)));
  assert.deepEqual(x.record().owed.map((o) => o.folder), [l.a]);
  // The viewing ends: the film's file is marked by the next round.
  x.w.watching = false;
  x.w.playing = [];
  await m.go();
  assert.equal(x.read(l.he(l.a)), WRAPPED);
});

test('while an episode plays, the other episodes of its season share its folder and wait with it; a film in another folder does not', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.eps[1], PLAIN);
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  x.w.playing = [x.host(l.eps[0].replace(/\.he\.srt$/, '.mkv'))];
  m.look('tv', path.posix.dirname(l.eps[1]));
  m.look('movie', l.b);
  await m.go();
  assert.equal(x.read(l.eps[1]), PLAIN);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('while somebody watches and it cannot be told what plays (Plex does not answer, or lists nothing while Viewing mode says somebody watches), no file is written anywhere, as before', async () => {
  for (const playing of [null, []] as const) {
    const x = world();
    const l = library(x);
    const m = x.machine();
    await m.go();
    x.put(l.he(l.b), PLAIN);
    x.w.watching = true;
    x.w.playing = playing as string[] | null;
    x.w.history.movie.unshift({ action: 1, subtitles_path: l.he(l.b) });
    await m.sweep();
    m.look('movie', l.b);
    await m.go();
    assert.equal(x.read(l.he(l.b)), PLAIN, String(playing));
  }
});

test('a whole pass still waits for the end of a viewing, whatever plays (it reads every file of the library)', async () => {
  const x = world();
  const l = library(x);
  x.w.watching = true;
  x.w.playing = [x.host(`${l.c}/Paper Kites (2024).mkv`)];
  const m = x.machine();
  await m.go();
  assert.equal(x.read(l.he(l.b)), OLDER);
  assert.equal(x.record().waiting?.why, 'viewing');
  x.w.watching = false;
  x.w.playing = [];
  await m.go();
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

test('files marked are also counted by the hour and the trigger, newest hour first, two days at most', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  x.w.clock = Date.UTC(2026, 10, 17, 16, 30);
  await m.go();
  x.w.clock = Date.UTC(2026, 10, 17, 17, 3);
  x.put(l.he(l.b), PLAIN);
  x.w.history.movie.unshift({ action: 1, subtitles_path: l.he(l.b) });
  await m.sweep();
  const hours = x.record().markedHours ?? [];
  assert.deepEqual(hours[0], ['2026-11-17T17', 'sweep', 1]);
  assert.ok(hours.some(([h, why]) => h === '2026-11-17T16' && why === 'pass'));
  for (let i = 0; i < 60; i++) {
    x.w.clock += 3_600_000;
    x.put(l.he(l.b), PLAIN);
    x.w.history.movie.unshift({ action: 3, subtitles_path: l.he(l.b), parsed_timestamp: `n${i}` } as never);
    await m.sweep();
  }
  assert.ok((x.record().markedHours ?? []).length <= 48);
});

test('the line of folders still to be told to Plex goes on during a viewing for every folder but the one of what plays, which waits for the viewing’s end', async () => {
  const x = world();
  const l = library(x);
  // The first pass writes in three folders; Plex does not take them yet, so they wait in the pass's own line.
  x.w.scanAnswer = 'failed';
  const m = x.machine();
  await m.go();
  assert.ok(m.scansWaiting() >= 3);
  x.w.scanAnswer = 'ok';
  x.w.watching = true;
  x.w.playing = [x.host(`${l.a}/Lumen Fall (2026).mkv`)];
  await m.go();
  assert.ok(x.w.plex.includes(x.host(l.b)));
  assert.ok(!x.w.plex.includes(x.host(l.a)));
  assert.equal(m.scansWaiting(), 1);
  x.w.watching = false;
  x.w.playing = [];
  await m.go();
  assert.ok(x.w.plex.includes(x.host(l.a)));
});

// The re-check of 17 November: Plex's path of what plays is not always Core's own string for that folder.
const playingForm = async (form: (hostVideo: string, lib: string) => string, expectHeld: 'its folder' | 'everything') => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  x.put(l.he(l.a), PLAIN);
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  x.w.playing = [form(x.host(`${l.a}/Lumen Fall (2026).mkv`), x.w.lib)];
  m.look('movie', l.a);
  m.look('movie', l.b);
  await m.go();
  assert.equal(x.read(l.he(l.a)), PLAIN, 'the playing film’s own subtitle was rewritten during its viewing');
  assert.equal(x.read(l.he(l.b)), expectHeld === 'its folder' ? WRAPPED : PLAIN, expectHeld);
};

test('the playing film’s folder is held when Plex names it in another letter case', () => playingForm((v, lib) => lib + v.slice(lib.length).replace('Lumen Fall', 'LUMEN fall'), 'its folder'));
test('the playing film’s folder is held when Plex’s path has a double slash or a dot part', () => playingForm((v, lib) => `${lib}//Movies/./Lumen Fall (2026)//Lumen Fall (2026).mkv`, 'its folder'));
test('the playing film’s folder is held when Plex names it with its letters composed another way (NFD)', async () => {
  const x = world();
  const l = library(x);
  const name = 'Caf\u00e9 Noir (2020)';
  const f = x.film(7, name, { 'he.srt': PLAIN });
  const m = x.machine();
  await m.go();
  x.put(`${f}/${name}.he.srt`, PLAIN);
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  x.w.playing = [x.host(`${f}/${name}.mkv`).normalize('NFD')];
  m.look('movie', f);
  m.look('movie', l.b);
  await m.go();
  assert.equal(x.read(`${f}/${name}.he.srt`), PLAIN);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});
test('a playing file on a disk that came back under another name ("<name> 1"), outside every library folder Core knows, makes what plays unknown: every folder waits', () => playingForm((v, lib) => `${lib} 1${v.slice(lib.length)}`, 'everything'));
test('a playing file outside the library altogether makes what plays unknown: every folder waits', () => playingForm(() => ['', 'Users', 'somebody', 'Movies', 'Home.mkv'].join('/'), 'everything'));

test('what plays is read again before each file of a folder when the last reading is older than five seconds: a play that starts in that folder after its first file was written leaves the rest of it as it was, owed for after the viewing', async () => {
  const x = world();
  const l = library(x);
  const m = x.machine();
  await m.go();
  for (const p of l.eps) x.put(p, PLAIN);
  x.w.watching = true;
  x.w.playing = [x.host(`${l.c}/Paper Kites (2024).mkv`)];
  const season = path.posix.dirname(l.eps[0]);
  // The play starts ten seconds after the first file was written (the files of a big folder take that long).
  x.w.onTold = () => {
    x.w.playing = [x.host(l.eps[1].replace(/\.he\.srt$/, '.mkv'))];
    x.w.clock += 10_000;
  };
  m.look('tv', season);
  await m.go();
  assert.equal(l.eps.filter((p) => x.read(p) === WRAPPED).length, 1);
  assert.deepEqual(x.record().owed.map((o) => o.folder), [season]);
});

test('the playing film’s folder is held when the engine names it with its letters decomposed and Plex composed', async () => {
  const x = world();
  const l = library(x);
  const name = 'Cafe\u0301 Noir (2020)';
  const f = x.film(7, name, { 'he.srt': PLAIN });
  const m = x.machine();
  await m.go();
  x.put(`${f}/${name}.he.srt`, PLAIN);
  x.put(l.he(l.b), PLAIN);
  x.w.watching = true;
  x.w.playing = [x.host(`${f}/${name}.mkv`).normalize('NFC')];
  m.look('movie', f);
  m.look('movie', l.b);
  await m.go();
  assert.equal(x.read(`${f}/${name}.he.srt`), PLAIN);
  assert.equal(x.read(l.he(l.b)), WRAPPED);
});

// Files made for players that lay lines out left to right: the end mark of each sentence stored at the line's start
// (engines/unflip.ts). Made-up lines.
const FLIPPED = `1\n${T1}\n.שלום לכולם\n?מה קרה -\n\n2\n00:00:15,000 --> 00:00:17,000\n...נו\n!כן\n`;
const FLIPPED_RIGHT = `1\n${T1}\nשלום לכולם.\n- מה קרה?\n\n2\n00:00:15,000 --> 00:00:17,000\nנו...\nכן!\n`;

test('a whole pass sets a flipped file’s end marks right and counts it; taking the marks out puts every mark back where the file had it', async () => {
  const x = world();
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': FLIPPED });
  const b = x.film(2, 'Quiet Harbour (2025)', { 'he.srt': PLAIN });
  const m = x.machine();
  await m.go();
  const fileA = `${a}/Lumen Fall (2026).he.srt`;
  assert.equal(x.read(fileA).replace(new RegExp(ANY_MARK.source, 'g'), ''), FLIPPED_RIGHT);
  assert.equal(x.read(`${b}/Quiet Harbour (2025).he.srt`), WRAPPED);
  let r = x.record();
  assert.deepEqual(some(r.counts), { changed: 2, flipped: 1, moved: 4 });
  // The two counts beside the ends are not ends: the ends still add up to the list.
  assert.equal(r.counts.changed + r.counts.missing, r.total);
  assert.deepEqual(r.moves, { files: 1, lines: 4, backFiles: 0, backLines: 0 });
  // What "take it all out" needs was kept, by the file's text, never by its path.
  const kept = [...x.mem.keys()].filter((k) => k.startsWith('subtitles.marks.flip.'));
  assert.equal(kept.length, 1);
  assert.doesNotMatch(JSON.stringify(x.mem.get(kept[0])), /Lumen|data/);
  m.setMode('off');
  x.w.clock += 60_000;
  await m.go();
  assert.equal(x.read(fileA), FLIPPED);
  assert.equal(x.read(`${b}/Quiet Harbour (2025).he.srt`), PLAIN);
  r = x.record();
  assert.deepEqual(some(r.counts), { changed: 2, flipped: 1, moved: 4 });
  assert.deepEqual(r.moves, { files: 1, lines: 4, backFiles: 1, backLines: 4 });
  // And on again: the same file is set right again.
  m.setMode('wrap');
  x.w.clock += 60_000;
  await m.go();
  assert.equal(x.read(fileA).replace(new RegExp(ANY_MARK.source, 'g'), ''), FLIPPED_RIGHT);
});

test('a flipped file the rule of before already marked is read once more by the next whole pass and set right; after that it is judged right and not read again', async () => {
  const x = world();
  // As rule 1 left it: each line wrapped, the end marks still at the start.
  const before = FLIPPED.split('\n').map((l) => (/[א-ת]/.test(l) ? `${RLE}${l}${PDF}` : l)).join('\n');
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': before });
  const file = `${a}/Lumen Fall (2026).he.srt`;
  const st = fs.statSync(x.host(file));
  // Its verdict of rule 1: right, for the marks on.
  const key = createHash('sha1').update(file).digest('hex').slice(0, 14);
  x.store.set(MARKS_FILES_KEY, { [key]: [st.size, st.mtimeMs, 'w1', 'm'] });
  x.store.set(MARKS_KEY, { mode: 'wrap', phase: 'running', why: 'daily', cursor: null, started: x.w.clock - 1, movedAt: x.w.clock - 1, total: null, done: 0, counts: {}, owed: [], touched: [] });
  const m = x.machine();
  await m.go();
  assert.equal(m.stats().read, 1);
  assert.equal(x.read(file).replace(new RegExp(ANY_MARK.source, 'g'), ''), FLIPPED_RIGHT);
  assert.deepEqual(some(x.record().counts), { changed: 1, flipped: 1, moved: 4 });
  x.w.clock += DAILY_MS;
  const reads = m.stats().read;
  await m.go();
  assert.equal(m.stats().read, reads);
  assert.deepEqual(some(x.record().counts), { alreadyRight: 1 });
});

test('a flipped file a download brings is set right by its folder’s pass, and the moves are counted in the record', async () => {
  const x = world();
  library(x);
  const m = x.machine();
  await m.go();
  const folder = x.film(9, 'Paper Moon (2023)', { 'he.srt': FLIPPED });
  assert.equal(await m.fixAndScan('movie', folder), 'done');
  assert.equal(x.read(`${folder}/Paper Moon (2023).he.srt`).replace(new RegExp(ANY_MARK.source, 'g'), ''), FLIPPED_RIGHT);
  assert.deepEqual(x.record().moves, { files: 1, lines: 4, backFiles: 0, backLines: 0 });
});

test('taking the marks out leaves a right file alone when a flipped copy of the same words elsewhere in the library was set right: the moves belong to the file they were made in', async () => {
  const x = world();
  const right = FLIPPED_RIGHT;
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': FLIPPED });
  const b = x.film(2, 'Quiet Harbour (2025)', { 'he.srt': right });
  const m = x.machine();
  await m.go();
  const fa = `${a}/Lumen Fall (2026).he.srt`;
  const fb = `${b}/Quiet Harbour (2025).he.srt`;
  // Both now read the same, marks and all.
  assert.equal(x.read(fa), x.read(fb));
  m.setMode('off');
  x.w.clock += 60_000;
  await m.go();
  assert.equal(x.read(fa), FLIPPED);
  assert.equal(x.read(fb), right);
});

test('a list of films far shorter than the films the films’ engine holds with a file (the subtitle engine’s copy out of step, as after the library’s move) tells nothing: no whole pass ends over it, the shows are still done, and the wait says how many of how many', async () => {
  const x = world();
  const l = library(x);
  // A first whole pass over the full lists.
  await x.machine().go();
  const first = x.record().lastWhole!;
  assert.equal(first.total, 7);
  // A day on, the subtitle engine lists 3 films of the 40 the films' engine holds with a file.
  x.w.clock += DAILY_MS;
  x.w.titles = { films: 40, shows: 1 };
  x.put(l.eps[0], PLAIN);
  const before = x.stamp(l.he(l.a));
  const m = x.machine();
  await m.go();
  const r = x.record();
  assert.deepEqual([r.phase, r.waiting?.why, r.waiting?.short], ['running', 'list', [{ kind: 'films', listed: 3, held: 40 }]]);
  // The owner's card says the list is out of step, not that it cannot be read.
  assert.equal(m.view().waiting, 'short');
  // The whole pass before stays the last one: a short list is never written down as the library.
  assert.deepEqual(r.lastWhole, first);
  assert.equal(x.read(l.eps[0]), WRAPPED);
  assert.equal(x.stamp(l.he(l.a)), before);
  assert.ok(x.w.logs.some((s) => s.includes('out of step with the library (it lists 3 films of the 40 the films’ engine holds with a file)')), x.w.logs.join('\n'));
  // A list a few titles behind (the engine takes new ones in within its hour) is a list: the pass ends.
  x.w.titles = { films: 8, shows: 1 };
  await x.machine().go();
  assert.deepEqual([x.record().phase, x.record().lastWhole?.total, x.record().lastWhole?.films], ['idle', 7, 3]);
  // The shows' half the same way.
  const y = world();
  library(y);
  y.w.titles = { films: 3, shows: 30 };
  await y.machine().go();
  assert.deepEqual([y.record().phase, y.record().waiting?.short], ['running', [{ kind: 'shows', listed: 1, held: 30 }]]);
});

test('the titles each engine holds are counted as the subtitle engine lists them: films with a file, shows with an episode file; an answer that is not a list tells nothing', async () => {
  const films = Promise.resolve([{ hasFile: true }, { hasFile: false }, { hasFile: true }, {}]);
  const shows = Promise.resolve([{ statistics: { episodeFileCount: 3 } }, { statistics: { episodeFileCount: 0 } }, {}]);
  assert.deepEqual(await countTitles(films, shows), { films: 3, shows: 2 });
  assert.deepEqual(await countTitles(Promise.reject(new Error('timeout')), Promise.resolve({ error: 'x' })), { films: null, shows: null });
});

test('a whole pass converts a Hebrew file in an older encoding and counts it beside its end (the counts still add up to the list); one whose encoding cannot be told is counted as such and left', async () => {
  const x = world();
  // "שלום לכולם, מה שלומכם?" in Windows-1255 (letters at 0xE0-0xFA), and a file too short to tell.
  const he = 'שלום לכולם, מה שלומכם?';
  const cp = Buffer.from([...`1\n${T1}\n`].map((c) => c.charCodeAt(0)).concat([...he].map((c) => (c.codePointAt(0)! >= 0x5d0 ? 0xe0 + c.codePointAt(0)! - 0x5d0 : c.charCodeAt(0))), [0x0a]));
  const a = x.film(1, 'Lumen Fall (2026)', { 'he.srt': cp });
  const b = x.film(2, 'Quiet Harbour (2025)', { 'he.srt': Buffer.from([...Buffer.from(`1\n${T1}\n`), 0xf9, 0xec, 0xe5, 0xed, 0x0a]) });
  await x.machine().go();
  const r = x.record();
  assert.equal(x.read(`${a}/Lumen Fall (2026).he.srt`), `1\n${T1}\n${RLE}${he}${PDF}\n`);
  assert.deepEqual(some(r.lastWhole!.counts), { changed: 1, converted: 1, skippedNotUtf8: 1 });
  assert.equal(r.converted, 1);
  assert.ok(fs.readdirSync(x.host(a)).some((n) => n.endsWith('.cineharbor-orig')));
  assert.ok(!fs.readdirSync(x.host(b)).some((n) => n.endsWith('.cineharbor-orig')));
});
