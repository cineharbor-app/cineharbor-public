/**
 * The direction marks of every Hebrew subtitle file (docs/STATE-MACHINES.md 9.22): the machine that makes the whole
 * library what the owner's mode says (`wrap`: each Hebrew line marked; `off`: no mark), and keeps it so.
 *
 * - A whole pass over the subtitle engine's own lists, in the background, behind a saved phase: it starts by itself
 *   after the update, when the owner changes the mode, once a day as the last net, and when a disk that was away is
 *   back. A restart carries on from the saved place; a mode changed in the middle starts it anew.
 * - The folder's pass (`fixAndScan`), asked by every writer of a subtitle file: after a download, a translation, a
 *   timing step, a re-time, a delete; and by the sweep of what the engine did by itself.
 * - One round every two minutes does what is owed: folders whose tidy was held, then the pass.
 * - The folders a pass wrote in are told to Plex one at a time, slowly, and never during a viewing.
 *
 * Nothing is written while subtitles are stopped on purpose, the library is locked, the engines are not ready, or
 * somebody watches (or that cannot be told). Only a path in the library is ever touched (engines/subplace.ts). The
 * files themselves are written only by `tidyFile` (engines/rtl.ts). The library disks are on USB and sleep: every
 * look at a file waits without holding up Core, with a limit, and a file already judged is only looked at by its
 * size and time.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { MARKS_RULE, TIDY_LIMIT_MS, folderScans, hebrewSrtName, tidyFileInTime, type FlipMemory, type MarksWant, type TidyResult } from '../engines/rtl.ts';
import { isTrialName } from '../engines/rtltrial.ts';
import { hostInLibrary, libraryPlace } from '../engines/subplace.ts';
import { MARKS_FILES_KEY, MARKS_FIRST_KEY, MARKS_FLIP_KEY, MARKS_KEY, MARKS_MODE_KEY, MARKS_SCANS_KEY, MARKS_SWEPT_KEY, WAIT_FRESH_MS, listedTooFew, noCounts, readMarks, readMarksMode, shortWords, type MarksCounts, type ShortList, type MarksRecord, type MarksTrigger, type MarksWait } from '../engines/submarks.ts';

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Hist = { subtitles_path?: string | null; parsed_timestamp?: string | null; timestamp?: string | null; action?: number };
type Kind = 'movie' | 'tv';
/** What was judged of a file: Hebrew lines and right (`m`), no Hebrew line (`n`), unusual (`x`), an old encoding (`u`). */
/** `rule`: the mode it was judged for and the number of the rule then (`w1`, `o1`): another rule is another question. */
type Known = [size: number, mtimeMs: number, rule: string, what: 'm' | 'n' | 'x' | 'u'];
const ruleTag = (want: MarksWant) => `${want === 'wrap' ? 'w' : 'o'}${MARKS_RULE}`;
/** The language code of Hebrew as the subtitle engine may spell it. */
const isHebrewCode = (code: string) => /^(he|heb|iw)(-|$)/i.test(code);

export interface MarksCtx {
  app: FastifyInstance;
  store: Store;
  /** The subtitle engine's reads (its lists and its history). */
  bazarr: () => { get<T>(p: string, limitMs?: number): Promise<T> };
  /** Given each page of the engine's history the sweep read (the count of downloads per site, engines/sitecount.ts, reads it instead of asking again). */
  historyRead?: (kind: 'movie' | 'tv', rows: unknown[]) => void;
  /** Nothing may be written to the library now: subtitles stopped on purpose (`stopped`), or the library locked by a move, a disk switch, Stop everything, a disk taken away, items moving (`locked`). Asked with no wait. */
  stopped: () => 'stopped' | 'locked' | null;
  /** The engines are ready. Asked often: it must cost nothing (Core's own phase, no question to Docker). */
  enginesReady: () => Promise<boolean>;
  /** Somebody watches now (Viewing mode's hold, or anything playing through Plex); null when it cannot be told. */
  watching: () => Promise<boolean | null>;
  /**
   * While somebody watches: the video files that play now through Plex, as the Mac names them; null when it cannot be
   * told. Plex reads a subtitle file when a play starts, so only the folder of what plays waits for the viewing's end.
   * Not given: every folder waits, as when it cannot be told.
   */
  playing?: () => Promise<string[] | null>;
  /** Whether the disk of a folder (as the engines see it) is there on the Mac; only `true` lets a file be read or written. */
  there: (containerFolder: string) => boolean | null;
  /** A path as the engines see it, as the Mac names it (Core's own mapping of the mounts); null when no library folder is set. */
  hostPath: (containerPath: string) => string | null;
  /** The library's folders as Core's settings name them: the main one and every other library disk's (the guard). */
  roots: () => string[];
  /** How many films the films' engine holds and how many shows the shows' engine, for a subtitle engine that lists none of a kind; null for one that cannot be asked. */
  titles: () => Promise<{ films: number | null; shows: number | null }>;
  /** The timing machine's answers (routes/subtiming.ts); absent until the subtitle routes are registered. */
  timing: () => { actOut: (path: string) => boolean; rewritten: (path: string, from: number, to: number) => void; notRewritten?: (path: string, from: number, to: number) => void } | undefined;
  /** For the folder's pass: the scan written down in Plex's owed list, and Plex asked. */
  oweScan: (hostFolder: string) => void;
  askPlex: (kind: Kind, hostFolder: string) => Promise<unknown>;
  /**
   * For the whole pass's own line of scans: Plex asked for ONE folder, now, with nothing written down elsewhere.
   * `ok`: Plex took it. `busy`: that library is being scanned, try later. `failed`: Plex did not answer. `none`: no
   * Plex is connected, or no library of it covers the folder: nobody to tell.
   */
  scanNow: (kind: Kind, hostFolder: string) => Promise<'ok' | 'busy' | 'failed' | 'none'>;
  log: (line: string) => void;
  /** Replaced by tests: the clock and the pauses of the pass. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How many files' verdicts are remembered (tests make it small), and how long one look at a file may take. */
  knownMax?: number;
  fileLimitMs?: number;
  /** The first look at a disk in a pass, which wakes it (replaced by tests), and how long it may take. */
  wake?: (root: string) => Promise<unknown>;
  wakeLimitMs?: number;
}

/** A read of one of the engine's lists is cut after this long, one try (the next round reads again). */
export const MARKS_READ_MS = 30_000;
/** The round: the first one two minutes after Core is ready, then every two minutes. */
export const MARKS_ROUND_MS = 2 * 60_000;
/**
 * The sweep of what the engine wrote by itself: two minutes after Core is ready, then every five minutes. Only the
 * rows of its history that are NEW since the last sweep send it to the disk, so a sweep with nothing new wakes no disk.
 */
const SWEEP_MS = 5 * 60_000;
/** A folder left for later because its file is too fresh (a minute) is looked at again this soon, not at the next round. */
const SOON_MS = 65_000;
/** The gates are asked again, and the pass rests, after this many files; the place is saved after this many folders. */
export const BATCH = 20;
const REST_MS = 1_000;
/** Plex is asked for one folder of a pass at most this often. */
export const SCAN_EVERY_MS = 5_000;
/** The daily net: a whole pass this long after the last one ended. */
export const DAILY_MS = 24 * 3600_000;
/** A sleeping USB disk may take long to spin up: its first look in a pass is given this long. */
export const WAKE_LIMIT_MS = 60_000;
/** A pass that waits for a silent disk is tried at every round for this long, then once in this long. */
export const DISK_EAGER_MS = 10 * 60_000;
export const DISK_RETRY_MS = 30 * 60_000;
const OWED_MAX = 200;
const OWED_DAYS_MS = 7 * 24 * 3600_000;
const KNOWN_MAX = 100_000;
/** What was judged is saved after this many stretches of a pass (and at its every stop): a restart reads the files since again. */
const KNOWN_SAVE_EVERY = 10;
/** A file's name in the memory of what was judged: a short hash of its path as the engines see it (no path is kept there). */
const keyOf = (enginePath: string) => createHash('sha1').update(enginePath).digest('hex').slice(0, 14);
const SCANS_MAX = 20_000;

const dirOf = (p: string) => p.replace(/\/[^/]*$/, '');
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

export function marksMachine(ctx: MarksCtx) {
  const { store } = ctx;
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const place = (enginePath: string) => libraryPlace(enginePath, { hostPath: ctx.hostPath, roots: ctx.roots });

  /** One read-change-write of the record, nothing awaited in the middle. False when it could not be written (said in the log). */
  const change = (fn: (r: MarksRecord | null) => MarksRecord | null | undefined): boolean => {
    try {
      const next = fn(readMarks(store));
      if (next !== undefined) store.set(MARKS_KEY, next);
      return true;
    } catch (err) {
      ctx.log(`Hebrew punctuation marks: the record could not be written: ${err}`);
      return false;
    }
  };
  const newPass = (mode: MarksWant, why: MarksRecord['why'], was: MarksRecord | null): MarksRecord => ({
    mode,
    phase: 'running',
    why,
    cursor: null,
    started: Math.max(now(), (was?.started ?? 0) + 1),
    movedAt: now(),
    total: null,
    done: 0,
    counts: noCounts(),
    lastWhole: was?.lastWhole,
    owed: was?.owed ?? [],
    awayFolders: was?.awayFolders,
    outsideSeen: was?.outsideSeen,
    moves: was?.moves,
    touched: was?.touched ?? [],
  });

  /**
   * The record made to say what the owner's mode asks for: none yet (the first start after the update), or one for
   * another mode (a switch whose record was not written): a whole pass, saved before anything is written.
   */
  const ensure = () =>
    change((r) => {
      const mode = readMarksMode(store);
      if (!r) return newPass(mode, 'first', null);
      if (r.mode !== mode) return newPass(mode, 'mode', r);
      return undefined;
    });

  /** Why nothing may be written right now, or null. The questions that wait come first; the stored ones are read after them. */
  const gate = async (): Promise<Exclude<MarksWait, 'list'> | null> => {
    const ready = await ctx.enginesReady().catch(() => false);
    const watching = await ctx.watching().catch(() => null);
    const stop = ctx.stopped();
    if (stop) return stop;
    // No library folder set: the engines have nothing to work on yet, and no path can be in the library.
    if (!ready || !ctx.roots().length) return 'engines';
    return watching === true ? 'viewing' : watching === null ? 'unknown' : null;
  };
  /** The gates once, and while somebody watches, the folders (as the Mac names them) of what plays: null when unknown. */
  type GateNow = { why: Exclude<MarksWait, 'list'> | null; playing: Set<string> | null };
  const gateNow = async (): Promise<GateNow> => {
    const why = await gate();
    lastGateAt = now();
    if (why !== 'viewing' || !ctx.playing) return (lastGate = { why, playing: null });
    const files = await ctx.playing().catch(() => null);
    // Somebody watches and nothing is listed as playing (Viewing mode's hold while a play starts): it cannot be told.
    // Nor when a file that plays is not a place in the library as Core names it (a disk back as "<name> 1", a place
    // Core does not know): its folder could not be told from the folders here, so every folder waits.
    const plain = (files ?? []).map((f) => path.normalize(f.normalize('NFC')));
    const known = plain.length > 0 && plain.every((f) => hostInLibrary(f, ctx.roots()) || hostInLibrary(f.toLowerCase(), ctx.roots().map((r) => r.toLowerCase())));
    const g: GateNow = { why, playing: known ? new Set(plain.map((f) => folderKey(path.dirname(f)))) : null };
    lastGate = g;
    return g;
  };
  /**
   * A folder as compared with what plays: the Mac's disks ignore letter case, Plex may compose letters another way
   * and write a path with a double slash; the same folder must compare equal however it is written.
   */
  const folderKey = (f: string) => path.normalize(f.normalize('NFC')).replace(/\/+$/, '').toLowerCase();
  /** The last answer of `gateNow`, for the write's own last question (no wait right before a rename). */
  let lastGate: GateNow | null = null;
  let lastGateAt = 0;
  /** What plays is read anew before a file when the last reading is older than this (a Plex call can take seconds). */
  const PLAYING_FRESH_MS = 5_000;
  /** What plays now, as last read, holds this folder (a viewing only; the stops are asked by `go` itself). */
  const playsHere = (folder: string) => !!lastGate && lastGate.why === 'viewing' && heldHere(lastGate, folder) !== null;
  /** Only the folder of what plays waits for a viewing; every other gate holds every folder. */
  const heldHere = (g: GateNow, folder: string, onMac = false): Exclude<MarksWait, 'list'> | null => {
    if (g.why !== 'viewing') return g.why;
    if (!g.playing) return 'viewing';
    const host = onMac ? folder : place(folder);
    return !host || g.playing.has(folderKey(host)) ? 'viewing' : null;
  };
  /** A viewing of a title whose folder is known holds only that folder: the rest of the work may go on. */
  const onlyItsFolder = (g: GateNow) => g.why === 'viewing' && !!g.playing;
  const noteWaiting = (why: MarksWait, short?: ShortList[]) =>
    change((r) => (r ? { ...r, waiting: { why, since: r.waiting?.why === why ? r.waiting.since : now(), seenAt: now(), ...(short?.length ? { short } : {}) } } : undefined));

  /** A folder written down for the round (bounded: past the limit the oldest goes, and the daily pass reaches its files). */
  const owe = (kind: Kind, folder: string, why: MarksTrigger = 'writer') => {
    ensure();
    return change((r) => (!r || r.owed.some((o) => o.folder === folder) ? undefined : { ...r, owed: [...r.owed, { kind, folder, at: now(), why }].slice(-OWED_MAX) }));
  };
  /** What each trigger marked, counted (for State now and the report: which way new files really get their marks). */
  const countMarked = (why: MarksTrigger, files: number) => void change((r) => (r ? { ...r, ...counted(r, why, files) } : undefined));
  /** The counts with `files` more for this trigger: since the record began, and by the hour (UTC), newest first (a new hour goes in front), 48 at most. */
  const counted = (r: MarksRecord, why: MarksTrigger, files: number): Pick<MarksRecord, 'marked' | 'markedHours'> => {
    const hour = new Date(now()).toISOString().slice(0, 13);
    const hours = (r.markedHours ?? []).filter((x) => Array.isArray(x) && x.length === 3);
    const at = hours.findIndex(([h, w]) => h === hour && w === why);
    const next: [string, MarksTrigger, number][] = at >= 0 ? hours.map((x, i) => (i === at ? [x[0], x[1], x[2] + files] : x)) : [[hour, why, files], ...hours];
    return { marked: { ...r.marked, [why]: (r.marked?.[why] ?? 0) + files }, markedHours: next.slice(0, 48) };
  };
  /**
   * The memory of punctuation moved in flipped files, one key a file text (engines/unflip.ts). A failed read throws:
   * the file is then not written (`failed`), rather than written without its marks put back.
   */
  // One key a file and a text written: the file's path as the engines see it is part of the key, so a right file with
  // the very same words in another folder is never given these moves (only a hash: no path is kept).
  const flipsAt = (enginePath: string): FlipMemory => {
    const keyFor = (sig: string) => `${MARKS_FLIP_KEY}.${createHash('sha1').update(`${enginePath}\n${sig}`).digest('hex').slice(0, 24)}`;
    return {
      get: (sig) => {
        const v = store.get<{ moves?: unknown }>(keyFor(sig));
        return v && typeof v.moves === 'string' ? v.moves : null;
      },
      put: (sig, moves) => store.set(keyFor(sig), { moves, at: now() }),
    };
  };
  /** Punctuation moved in files, added to the record's count since it began (State now, the report). */
  const countConverted = (files: number) => files && void change((r) => (r ? { ...r, converted: (r.converted ?? 0) + files } : undefined));
  const countMoves = (want: MarksWant, files: number, lines: number) =>
    files &&
    void change((r) => {
      if (!r) return undefined;
      const m = r.moves ?? { files: 0, lines: 0, backFiles: 0, backLines: 0 };
      return { ...r, moves: want === 'wrap' ? { ...m, files: m.files + files, lines: m.lines + lines } : { ...m, backFiles: m.backFiles + files, backLines: m.backLines + lines } };
    });
  /** The trigger of the folder pass that runs now (one at a time: `tidying`). */
  let trigger: MarksTrigger = 'writer';
  // (With no library folder set at all, nothing is "outside" it: there is nothing to be in.)
  const sawOutside = (n = 1) => void (ctx.roots().length && change((r) => (r ? { ...r, outsideSeen: { n: (r.outsideSeen?.n ?? 0) + n, at: now() } } : undefined)));

  // ---- What was already judged: a file whose size and time are as remembered, for the same mode, is not read again.
  let known: Map<string, Known> | null = null;
  let knownChanged = false;
  const knownMap = () => {
    if (!known) {
      const stored = store.get<Record<string, Known>>(MARKS_FILES_KEY);
      known = new Map(isObject(stored) ? Object.entries(stored).filter(([, v]) => Array.isArray(v) && v.length === 4) : []);
    }
    return known;
  };
  // Which entries a pass still needs: those seen in this pass or the one before. Past the limit only an entry seen in
  // neither is dropped; with none such, a new verdict is simply not kept (dropping the oldest would drop the very entry
  // the pass needs next, and every file would be read every day).
  const knownMax = ctx.knownMax ?? KNOWN_MAX;
  let seenNow = new Set<string>();
  let seenBefore = new Set<string>();
  let passesHere = 0;
  let noRoom = false;
  const stats = { read: 0, known: 0 };
  const remember = (enginePath: string, r: TidyResult, want: MarksWant) => {
    const m = knownMap();
    const what = r.end === 'changed' || r.end === 'right' ? ((r.hebrew ?? 0) > 0 ? 'm' : 'n') : r.end === 'odd' ? 'x' : r.end === 'notUtf8' ? 'u' : null;
    const key = keyOf(enginePath);
    if (!what || r.size == null || r.mtimeMs == null) {
      if (m.delete(key)) knownChanged = true;
      return;
    }
    if (!m.has(key) && m.size >= knownMax) {
      // Since Core started, one whole pass must have gone by before anything counts as "no longer seen".
      if (noRoom || passesHere < 1) return;
      let dropped = false;
      for (const k of m.keys())
        if (!seenNow.has(k) && !seenBefore.has(k)) {
          m.delete(k);
          dropped = true;
          break;
        }
      if (!dropped) return void (noRoom = true);
    }
    m.set(key, [r.size, r.mtimeMs, ruleTag(want), what]);
    seenNow.add(key);
    knownChanged = true;
  };
  const saveKnown = () => {
    if (!known || !knownChanged) return;
    try {
      store.set(MARKS_FILES_KEY, Object.fromEntries(known));
      knownChanged = false;
    } catch {
      // Only a memory of what was read: the next pass reads those files again.
    }
  };
  /** A promise with a limit: null when it took too long or failed (the disk sleeps, or is gone). */
  const fileLimit = ctx.fileLimitMs ?? TIDY_LIMIT_MS;
  const LATE = Symbol('late');
  /** `LATE` when it took too long (the disk does not answer), null when it failed. */
  const inTimeOr = <T>(p: Promise<T>, ms = fileLimit): Promise<T | null | typeof LATE> => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([p.catch(() => null), new Promise<typeof LATE>((r) => (timer = setTimeout(() => r(LATE), ms)))]).finally(() => clearTimeout(timer));
  };
  const inTime = async <T>(p: Promise<T>, ms = fileLimit): Promise<T | null> => {
    const r = await inTimeOr(p, ms);
    return r === LATE ? null : r;
  };
  /** The file is as it was when judged for this mode: what it was judged to be; null: it must be read. */
  const knownAs = async (enginePath: string, host: string, want: MarksWant): Promise<Known[3] | null | typeof LATE> => {
    const key = keyOf(enginePath);
    const k = knownMap().get(key);
    if (!k) return null;
    const st = await inTimeOr(fsp.lstat(host));
    if (st === LATE) return LATE;
    if (!st || !st.isFile() || st.size !== k[0] || st.mtimeMs !== k[1]) return null;
    // An unusual file and an old encoding stay so whatever the mode and the rule.
    if (!(k[3] === 'x' || k[3] === 'u' || k[2] === ruleTag(want))) return null;
    seenNow.add(key);
    stats.known++;
    return k[3];
  };
  /**
   * A folder as it really is: a title's folder may be a link that leads elsewhere (into the downloads folder, off the
   * library). True when the place it leads to is in the library, false when it is not, null when it is not there,
   * `LATE` when the disk did not answer in time. The library's own folders are taken as they really are too.
   */
  let realRootsAt = 0;
  let realRootsKept: string[] = [];
  const realRoots = async () => {
    if (Date.now() - realRootsAt < 60_000 && realRootsKept.length) return realRootsKept;
    const roots = ctx.roots();
    const real = await Promise.all(roots.map((r) => inTime(fsp.realpath(r))));
    realRootsKept = [...new Set([...roots, ...real.filter((r): r is string => !!r)])];
    realRootsAt = Date.now();
    return realRootsKept;
  };
  const really = async (hostFolder: string): Promise<boolean | null | typeof LATE> => {
    const real = await inTimeOr(fsp.realpath(hostFolder));
    if (real === LATE || real === null) return real;
    return real === hostFolder || hostInLibrary(real, await realRoots());
  };

  // ---- The folders a pass wrote in, told to Plex one at a time. Kept apart from Plex's own owed list, which is sent
  // whole at every retry: thousands of folders must not flow to Plex at once, nor during a viewing.
  let scans: { kind: Kind; folder: string; at: number }[] | null = null;
  const scanList = () => {
    if (!scans) {
      const stored = store.get<{ kind: Kind; folder: string; at?: number }[]>(MARKS_SCANS_KEY);
      scans = Array.isArray(stored) ? stored.filter((s) => isObject(s) && typeof s.folder === 'string').map((s) => ({ kind: s.kind, folder: s.folder, at: typeof s.at === 'number' ? s.at : now() })) : [];
    }
    return scans;
  };
  const saveScans = () => {
    try {
      store.set(MARKS_SCANS_KEY, scanList());
    } catch {
      // Not saved: a restart loses the asks still waiting; the files themselves are right.
    }
  };
  const queueScan = (kind: Kind, folder: string) => {
    const q = scanList();
    if (q.some((s) => s.folder === folder)) return;
    q.push({ kind, folder, at: now() });
    if (q.length > SCANS_MAX) q.splice(0, q.length - SCANS_MAX);
  };
  let draining: Promise<void> | null = null;
  const drainOnce = async () => {
    const q = scanList();
    let told = 0;
    let busy = 0;
    let dropped = 0;
    try {
      while (q.length) {
        // Not while the library is not to be touched, nor for the folder of what plays now: the line waits for the
        // next round. During a viewing the other folders are told (a scan of one folder is light).
        const g = await gateNow();
        if (g.why && !onlyItsFolder(g)) return;
        const next = q.find((x) => !heldHere(g, x.folder, true));
        if (!next) return;
        const r = await ctx.scanNow(next.kind, next.folder).catch(() => 'failed' as const);
        if (r === 'failed') return;
        if (r === 'busy') {
          // Plex scans that library now: the same folder is asked again, a minute at most, then at the next round.
          if (++busy > 12) return;
          await sleep(SCAN_EVERY_MS);
          continue;
        }
        busy = 0;
        if (r === 'none') dropped++;
        const i = q.indexOf(next);
        if (i >= 0) q.splice(i, 1);
        if (++told % BATCH === 0) saveScans();
        await sleep(SCAN_EVERY_MS);
      }
    } finally {
      if (told % BATCH !== 0 || !q.length) saveScans();
      // Folders nobody could be told of (no Plex connected, or no library of it covers them): counted, for State now.
      if (dropped) change((r) => (r ? { ...r, scansDropped: { n: (r.scansDropped?.n ?? 0) + dropped, at: now() } } : undefined));
    }
  };
  /** The line of scans, one flight at a time; it runs beside the pass and is woken by every round. */
  const drain = () => {
    if (!draining && scanList().length) draining = drainOnce().catch((err) => ctx.log(`Hebrew punctuation marks: the scans could not be asked: ${err}`)).finally(() => (draining = null));
    return draining ?? Promise.resolve();
  };

  // Files the engine's own list names as another language, whatever their names look like (kept from the last list read).
  let notHebrew = new Set<string>();
  // The halves the last read of the lists found out of step with their engines (`readIndex`), for the waiting note.
  let lastShort: ShortList[] = [];

  // The folder's pass, for every writer of a subtitle file and for what is owed. It is held like the whole pass (a
  // file is never rewritten under a viewing), and a held folder is written down and tried again by the round.
  const kept = new Set<string>();
  const scans0 = folderScans({
    hostFolder: (f) => place(f),
    there: ctx.there,
    really: async (hostFolder) => {
      const r = await really(hostFolder);
      // Not there: the reading of the folder says so itself. No answer in time: left for later.
      return r === LATE ? null : r === null ? true : r;
    },
    ours: (file) => hostInLibrary(file, ctx.roots()),
    want: () => readMarksMode(store),
    askPlex: ctx.askPlex,
    oweScan: ctx.oweScan,
    timing: { actOut: (p) => ctx.timing()?.actOut(p) ?? false, rewritten: (p, from, to) => ctx.timing()?.rewritten(p, from, to), notRewritten: (p, from, to) => ctx.timing()?.notRewritten?.(p, from, to) },
    held: async (kind, folder) => {
      const why = heldHere(await gateNow(), folder);
      if (why) {
        kept.add(folder);
        owe(kind, folder, trigger);
      }
      return why;
    },
    // Right before each write, with no wait: the stops, and what plays as last read (read anew before each file).
    go: (folder) => !ctx.stopped() && !playsHere(folder),
    // Before each file of a folder: what plays is read anew (a play may start while the folder's files are done).
    beforeFile: async (_kind, folder) => heldHere(lastGate && now() - lastGateAt < PLAYING_FRESH_MS ? lastGate : await gateNow(), folder) === null,
    busy: (kind, folder) => {
      kept.add(folder);
      owe(kind, folder, trigger);
      // Most often its file is only too fresh (written within the last minute): looked at again a minute on.
      soon();
    },
    wrote: (_folder, files) => countMarked(trigger, files),
    outside: () => sawOutside(),
    notHebrew: (p) => notHebrew.has(p),
    judged: (p, r, want) => {
      if (r.end === 'changed' || r.end === 'right' || r.end === 'odd' || r.end === 'notUtf8') stats.read++;
      remember(p, r, want);
      if (r.end === 'changed' && r.moved) countMoves(want, 1, r.moved);
      if (r.end === 'changed' && r.converted) countConverted(1);
    },
    flipsAt,
    now,
    log: ctx.log,
  });
  // One folder pass at a time (rule 4): a writer's, the window's, the sweep's and the round's wait their turn, so
  // two never read and write one folder at once, and each knows its own trigger.
  let tidying: Promise<unknown> = Promise.resolve();
  const tidy = (why: MarksTrigger, kind: Kind, folder: string, onlyIfChanged = false, gated = false, writerDone = false): Promise<'done' | 'held' | 'outside'> => {
    const run = tidying.then(async () => {
      trigger = why;
      return scans0.fixAndScan(kind, folder, onlyIfChanged, gated, writerDone);
    });
    tidying = run.catch(() => {});
    return run;
  };
  /** The folder's pass as every writer asks for it; what it judged is saved at its end. */
  const fixAndScan = async (kind: Kind, folder: string, onlyIfChanged = false, gated = false, writerDone = false): Promise<'done' | 'held' | 'outside'> => {
    try {
      return await tidy('writer', kind, folder, onlyIfChanged, gated, writerDone);
    } finally {
      saveKnown();
    }
  };
  /**
   * The owner opened a title's subtitles: its folder is written down and the round woken. Answers at once; the look
   * itself goes through the round (its gates, one folder at a time), and a folder whose Hebrew files are all as
   * judged costs a listing and a look at each file's size and time.
   */
  const look = (kind: Kind, folder: string) => {
    if (!place(folder)) return;
    owe(kind, folder, 'window');
    void round().catch(() => {});
  };
  // A round a minute on, asked for by a folder whose file was too fresh; one such timer at a time.
  let soonTimer: NodeJS.Timeout | null = null;
  const soon = () => {
    // (Not under a test's own clock: a test runs its rounds itself.)
    if (soonTimer || ctx.sleep) return;
    soonTimer = setTimeout(() => {
      soonTimer = null;
      void round().catch(() => {});
    }, SOON_MS).unref();
  };

  /**
   * The engine's list of subtitle files, read in two halves: the films and the shows. A half that could not be read, or
   * is not what a list looks like, has told nothing (rule 6): an answer that is not `{ data: [...] }`, an item that is
   * not an object, an item whose `subtitles` is not a list of objects, a show with no number; and a half that is EMPTY
   * while its own engine holds titles or cannot say (a subtitle engine that has not been told of them yet). The other
   * half may still be worked on. The whole answer tells nothing (null) when both halves do, when titles are listed
   * with not one subtitle entry of any kind (an engine that has not looked at the disks yet), or when entries are
   * listed and not one has a path (the field is named otherwise).
   * Hebrew is told by the language code (`he`, `heb`, `iw`, whatever the letters' case). When the lists give NO file
   * that code and yet name `.srt` files with a Hebrew name, the engine spells the language another way: those files
   * are taken by their name (`byName`, said in State now), and no file is noted as "another language".
   */
  const readIndex = async (): Promise<{ files: { kind: Kind; path: string }[]; films: number | null; shows: number | null; other: Set<string>; byName: number } | null> => {
    const b = ctx.bazarr();
    const list = async (p: string) => {
      const r = await b.get<{ data?: unknown }>(p, MARKS_READ_MS).catch(() => null);
      return isObject(r) && Array.isArray(r.data) ? (r.data as unknown[]) : null;
    };
    type Half = { hebrew: Map<string, Kind>; other: Map<string, Kind>; entries: number; withPath: number };
    const half = (): Half => ({ hebrew: new Map(), other: new Map(), entries: 0, withPath: 0 });
    /** False when the items are not what the engine's items look like. */
    const take = (kind: Kind, items: unknown[], h: Half): boolean => {
      for (const it of items) {
        if (!isObject(it) || !Array.isArray(it.subtitles)) return false;
        for (const s of it.subtitles as unknown[]) {
          // A track inside the video has no path: listed, and not a file.
          if (!isObject(s) || typeof s.code2 !== 'string' || !(s.path == null || typeof s.path === 'string')) return false;
          h.entries++;
          if (typeof s.path !== 'string') continue;
          h.withPath++;
          if (!/\.srt$/i.test(s.path) || isTrialName(path.posix.basename(s.path))) continue;
          (isHebrewCode(s.code2) ? h.hebrew : h.other).set(s.path, kind);
        }
      }
      return true;
    };
    let held: { films: number | null; shows: number | null } | null = null;
    const engines = async () => (held ??= await ctx.titles().catch(() => ({ films: null, shows: null })));
    lastShort = [];
    /**
     * A half that lists far fewer titles than its own engine holds with a file has told nothing either (rule 6): the
     * subtitle engine's copy of the list is out of step (on 21 November its films' table took in 17 of some 460 films
     * after the move of the library, and a whole pass "ended" over 33 files of 1,178). Not a library that shrank: the
     * films are there. The engine that cannot say how many it holds is no witness: the half is taken as it is.
     */
    const short = async (kind: 'films' | 'shows', listed: number) => {
      const has = (await engines())[kind];
      if (has == null || !listedTooFew(listed, has)) return false;
      lastShort.push({ kind, listed, held: has });
      return true;
    };
    // The films.
    const films = half();
    const movies = await list('/movies?start=0&length=-1');
    let filmsRead = !!movies && take('movie', movies, films);
    if (filmsRead && !movies!.length) filmsRead = (await engines()).films === 0;
    else if (filmsRead && (await short('films', movies!.length))) filmsRead = false;
    // The shows, each one's episodes.
    const shows = half();
    const series = await list('/series?start=0&length=-1');
    let showsRead = !!series;
    let n = 0;
    for (const s of series ?? []) {
      const episodes = isObject(s) && typeof s.sonarrSeriesId === 'number' ? await list(`/episodes?seriesid[]=${s.sonarrSeriesId}`) : null;
      if (!episodes || !take('tv', episodes, shows)) {
        showsRead = false;
        break;
      }
      // The engine is not asked for hundreds of lists in one breath.
      if (++n % BATCH === 0) await sleep(REST_MS);
    }
    if (showsRead && !series!.length) showsRead = (await engines()).shows === 0;
    else if (showsRead && (await short('shows', series!.length))) showsRead = false;
    if (!filmsRead && !showsRead) return null;
    const read = [filmsRead ? films : null, showsRead ? shows : null].filter((h): h is Half => !!h);
    const titles = (filmsRead ? movies!.length : 0) + (showsRead ? series!.length : 0);
    const entries = read.reduce((a, h) => a + h.entries, 0);
    if (titles > 0 && entries === 0) return null;
    if (entries > 0 && read.reduce((a, h) => a + h.withPath, 0) === 0) return null;
    const hebrew = new Map<string, Kind>();
    const other = new Map<string, Kind>();
    for (const h of read) {
      for (const [p, k] of h.hebrew) hebrew.set(p, k);
      for (const [p, k] of h.other) other.set(p, k);
    }
    let byName = 0;
    if (!hebrew.size)
      for (const [p, k] of other)
        if (hebrewSrtName(path.posix.basename(p))) {
          hebrew.set(p, k);
          byName++;
        }
    return {
      files: [...hebrew].map(([p, kind]) => ({ kind, path: p })).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0)),
      films: filmsRead ? movies!.length : null,
      shows: showsRead ? series!.length : null,
      // A list that found no Hebrew file by its code is no witness for "this file is another language".
      other: byName || !hebrew.size ? new Set() : new Set(other.keys()),
      byName,
    };
  };

  /**
   * The whole pass, from its saved place. Folder by folder (the list is in path order). A file already judged is only
   * looked at by its size and time; the others are tidied one after the other. The place, the counts, what was judged
   * and the scans to ask are saved every 20 folders; before the first write of such a stretch the record is marked,
   * so that a restart inside it asks Plex again for the folders after the saved place. It ends when the list ends,
   * when a gate closes, or when the record says another pass.
   */
  const pass = async () => {
    const begun = readMarks(store);
    if (!begun || begun.phase !== 'running') return;
    const { started, mode } = begun;
    const index = await readIndex();
    const mine = (r: MarksRecord | null): r is MarksRecord => !!r && r.phase === 'running' && r.started === started && readMarksMode(store) === mode;
    if (!mine(readMarks(store))) return;
    if (!index) {
      noteWaiting('list', lastShort);
      return void ctx.log(
        lastShort.length
          ? `Hebrew punctuation marks: the subtitle engine’s lists are out of step with the library (${shortWords(lastShort)}); nothing is written, and they are read again at the next round`
          : 'Hebrew punctuation marks: the subtitle engine’s list of files could not be read (no answer, or not a list); nothing is written, and it is read again at the next round',
      );
    }
    notHebrew = index.other;
    const files = index.files;
    // Both halves read: only then can this pass end as a whole one, and only then is the first note written.
    const whole = index.films != null && index.shows != null;
    // What the pass before this one saw is still needed; what neither saw may make room.
    seenBefore = seenNow;
    seenNow = new Set();
    noRoom = false;
    // The saved place belongs to the list it was made under: with other halves read now (a list that came back), the
    // files before it were never looked at. The place is dropped and the pass begins at the top; what was done is
    // found as judged, one look at each file's size and time.
    const halves = `${index.films != null ? 'f' : ''}${index.shows != null ? 's' : ''}`;
    const kept = begun.halves === halves;
    if (begun.cursor != null && !kept && !change((r) => (mine(r) ? { ...r, cursor: null, done: 0, counts: noCounts(), dirty: undefined } : undefined))) return;
    const from = !kept || begun.cursor == null ? 0 : files.findIndex((f) => f.path > begun.cursor!);
    let at = from < 0 ? files.length : from;
    // The note of the first whole pass, written before its first file: what was about to be changed, for State now.
    try {
      if (whole && !store.get(MARKS_FIRST_KEY)) store.set(MARKS_FIRST_KEY, { at: now(), mode, total: files.length });
    } catch (err) {
      return void ctx.log(`Hebrew punctuation marks: the note of the first pass could not be written, so no file is written: ${err}`);
    }
    // A stretch a restart cut after its first write: its folders are told to Plex again, written this time or not.
    let rescan = begun.dirty && kept ? BATCH : 0;
    // The pass moves from here: a long wait before this is not "a pass that does not move".
    if (!change((r) => (mine(r) ? { ...r, halves, total: files.length, done: Math.max(r.done, at), movedAt: now(), diskTriedAt: now(), waiting: r.waiting?.why === 'list' && whole ? undefined : r.waiting } : undefined)) || !mine(readMarks(store))) return;
    const away = new Set<string>();
    const lateInARow = new Map<string, number>();
    const silent = new Set<string>();
    // Each disk is woken once in a pass, before its first file: one look at its library folder, given a minute (a
    // USB disk that sleeps takes its time to spin up). Only after that do the short limits of each file count.
    const woken = new Set<string>();
    const wake = async (disk: string) => {
      if (woken.has(disk)) return;
      woken.add(disk);
      const r = await inTimeOr((ctx.wake ?? ((root: string) => fsp.stat(root)))(disk), ctx.wakeLimitMs ?? WAKE_LIMIT_MS);
      if (r === LATE) silent.add(disk);
    };
    let stretch = { counts: noCounts(), done: 0, folders: 0, later: [] as { kind: Kind; folder: string }[], touched: [] as string[], dirty: false, last: null as string | null };
    let stretches = 0;
    let countedPass = 0;
    /** `last`: the pass stops here (its end, a gate, another pass): everything is saved. */
    const save = (last = true): boolean => {
      const s = stretch;
      if (!s.folders && !s.dirty) return true;
      if (last || ++stretches % KNOWN_SAVE_EVERY === 0) saveKnown();
      saveScans();
      const ok = change((r) => {
        if (!mine(r)) return undefined;
        const sum = { ...r.counts };
        for (const k of Object.keys(sum) as (keyof MarksCounts)[]) sum[k] += s.counts[k];
        let owed = r.owed;
        for (const o of s.later) if (!owed.some((x) => x.folder === o.folder)) owed = [...owed, { ...o, at: now() }].slice(-OWED_MAX);
        const marks = countedPass ? counted(r, 'pass', countedPass) : {};
        countedPass = 0;
        if (s.counts.flipped) {
          const m = r.moves ?? { files: 0, lines: 0, backFiles: 0, backLines: 0 };
          (marks as Partial<MarksRecord>).moves = mode === 'wrap' ? { ...m, files: m.files + s.counts.flipped, lines: m.lines + s.counts.moved } : { ...m, backFiles: m.backFiles + s.counts.flipped, backLines: m.backLines + s.counts.moved };
        }
        if (s.counts.converted) (marks as Partial<MarksRecord>).converted = (r.converted ?? 0) + s.counts.converted;
        return { ...r, ...marks, cursor: s.last ?? r.cursor, done: r.done + s.done, counts: sum, movedAt: now(), waiting: r.waiting && (r.waiting.why === 'list' || r.waiting.why === 'disk') ? r.waiting : undefined, dirty: undefined, owed, touched: [...s.touched.reverse(), ...r.touched].slice(0, 5) };
      });
      stretch = { counts: noCounts(), done: 0, folders: 0, later: [], touched: [], dirty: false, last: null };
      return ok && mine(readMarks(store));
    };
    /** Before the first write of a stretch: the record says a write may have happened after its saved place. */
    const markDirty = (): boolean => {
      if (stretch.dirty) return true;
      if (!change((r) => (mine(r) ? { ...r, dirty: true } : undefined)) || !mine(readMarks(store))) return false;
      stretch.dirty = true;
      return true;
    };
    let sinceGate = BATCH;
    while (at < files.length) {
      if (sinceGate >= BATCH) {
        // A rest, then the gates; what is stored is read after both waits.
        sinceGate = 0;
        await sleep(REST_MS);
        const why = await gate();
        if (!mine(readMarks(store))) return void save();
        if (why) {
          save();
          return void noteWaiting(why);
        }
      }
      const stop = ctx.stopped();
      if (stop) {
        save();
        return void noteWaiting(stop);
      }
      if (!mine(readMarks(store))) return void save();
      // One folder: its files stand next to each other in the list.
      const folder = dirOf(files[at].path);
      const kind = files[at].kind;
      let to = at;
      while (to < files.length && dirOf(files[to].path) === folder) to++;
      const hostFolder = place(folder);
      const there = () => ctx.there(folder);
      let wrote = false;
      let wroteFiles = 0;
      let rightHere = false;
      let later = false;
      const c = stretch.counts;
      // The disk this folder is on (its library folder), for a disk that is there and does not answer.
      const disk = hostFolder ? (ctx.roots().find((r) => hostFolder.startsWith(`${r}/`)) ?? '') : '';
      const tooLate = () => {
        const n = (lateInARow.get(disk) ?? 0) + 1;
        lateInARow.set(disk, n);
        if (n >= 2) silent.add(disk);
      };
      if (disk && hostFolder && there() === true) await wake(disk);
      // The folder as it really is: a title's folder that is a link out of Movies and TV is not the library.
      const real = hostFolder && there() === true && !silent.has(disk) ? await really(hostFolder) : true;
      if (real === LATE) tooLate();
      // A look that ran out of time on a disk that is not (yet) called silent: its folder is owed like any other.
      if (real === LATE && !silent.has(disk)) later = true;
      for (const f of files.slice(at, to)) {
        const host = place(f.path);
        if (!host || !hostFolder || real === false) {
          c.outside++;
          continue;
        }
        if (there() !== true) {
          c.diskAway++;
          away.add(folder);
          continue;
        }
        // Two looks in a row that got no answer in time: the disk is there and silent. Its files wait for the next
        // pass, so that looks left hanging do not hold up every other read of Core.
        if (silent.has(disk) || real === LATE) {
          c.later++;
          continue;
        }
        if (ctx.timing()?.actOut(f.path)) {
          c.later++;
          later = true;
          continue;
        }
        const was = await knownAs(f.path, host, mode);
        if (was === LATE) {
          tooLate();
          c.later++;
          later = true;
          continue;
        }
        if (was) {
          lateInARow.set(disk, 0);
          c[was === 'm' ? 'alreadyRight' : was === 'n' ? 'noHebrew' : was === 'x' ? 'skippedOdd' : 'skippedNotUtf8']++;
          if (was === 'm') rightHere = true;
          continue;
        }
        const r = await tidyFileInTime(
          host,
          mode,
          {
            there,
            // Read anew right before the write, with no wait: the stored stops, this pass still the record's own, a
            // timing act that began during the read; and the record marked before the stretch's first write.
            go: () => !ctx.stopped() && mine(readMarks(store)) && !ctx.timing()?.actOut(f.path) && markDirty(),
            beforeWrite: (size, next) => ctx.timing()?.rewritten(f.path, size, next),
            writeFailed: (size, next) => ctx.timing()?.notRewritten?.(f.path, size, next),
            flips: flipsAt(f.path),
            now,
          },
          fileLimit,
        );
        // (For tests: how many files were looked into, a file that is not there aside.)
        if (r.end !== 'missing') stats.read++;
        if (r.late) tooLate();
        else lateInARow.set(disk, 0);
        remember(f.path, r, mode);
        const marked = (r.hebrew ?? 0) > 0;
        if (r.end === 'changed') {
          wrote = true;
          wroteFiles++;
          if (r.moved) {
            c.flipped++;
            c.moved += r.moved;
          }
          if (r.converted) c.converted++;
        }
        if (r.end === 'changed' || r.end === 'right') {
          c[marked ? (r.end === 'changed' ? 'changed' : 'alreadyRight') : 'noHebrew']++;
          if (marked) {
            rightHere = true;
            stretch.touched.push(f.path);
          }
        } else if (r.end === 'odd') c.skippedOdd++;
        else if (r.end === 'notUtf8') c.skippedNotUtf8++;
        else if (r.end === 'away') {
          c.diskAway++;
          away.add(folder);
        } else if (r.end === 'missing') c.missing++;
        else if (r.end === 'failed') c.failed++;
        else if (r.end === 'gone') c.gone++;
        else if (r.end === 'outside') c.outside++;
        else if (r.end === 'busy' || r.end === 'recent' || r.end === 'held') {
          c.later++;
          later = true;
        }
      }
      if (later) stretch.later.push({ kind, folder });
      if (wroteFiles) countedPass += wroteFiles;
      if (hostFolder && (wrote || (rescan > 0 && rightHere))) queueScan(kind, hostFolder);
      if (rescan > 0) rescan--;
      stretch.done += to - at;
      stretch.folders++;
      stretch.last = files[to - 1].path;
      sinceGate += to - at;
      at = to;
      if (stretch.folders >= BATCH) {
        if (!save(false)) return;
        void drain();
      }
    }
    if (!save()) return;
    passesHere++;
    if (!whole) {
      // Half of the lists could not be read: what was read is done, and the pass is not over. It begins again at the
      // next round (the files done now are found as judged then) and ends only when both halves were read.
      const short = lastShort;
      change((r) => (mine(r) ? { ...r, cursor: null, done: 0, total: null, counts: noCounts(), waiting: { why: 'list', since: r.waiting?.why === 'list' ? r.waiting.since : now(), seenAt: now(), ...(short.length ? { short } : {}) } } : undefined));
      return void ctx.log(`Hebrew punctuation marks: the subtitle engine’s list of ${index.films == null ? 'films' : 'shows'} ${short.length ? `is out of step with the library (${shortWords(short)})` : 'could not be read'}; the ${files.length} file(s) of the other list were looked at, and the pass goes on at the next round`);
    }
    if (silent.size) {
      // A disk that is there did not answer in time: its files were not looked at. The pass is not over: it waits for
      // the disk and begins again at a later round (what was done is found as judged).
      change((r) => (mine(r) ? { ...r, cursor: null, done: 0, total: null, counts: noCounts(), diskTriedAt: now(), waiting: { why: 'disk', since: r.waiting?.why === 'disk' ? r.waiting.since : now(), seenAt: now() } } : undefined));
      return void ctx.log(`Hebrew punctuation marks: ${silent.size} library disk(s) did not answer in time; their files were left, and the pass is tried again`);
    }
    const titles = index.films! + index.shows!;
    let end: MarksRecord | undefined;
    change((r) =>
      mine(r)
        ? (end = { ...r, phase: 'idle', cursor: null, waiting: undefined, lastWhole: { at: now(), mode, total: files.length, counts: r.counts, titles, films: index.films!, shows: index.shows!, before: r.lastWhole?.total, byName: index.byName || undefined }, awayFolders: away.size ? [...away].slice(0, 5) : undefined })
        : undefined,
    );
    if (end) ctx.log(`Hebrew punctuation marks: a whole pass (${mode}, ${end.why}) ended: ${files.length} file(s) listed in ${titles} title(s); ${JSON.stringify(end.counts)}`);
  };

  /** One round: the record made to say the mode; then, when nothing holds, the owed folders, a pass that is due, the pass; and the line of scans woken. */
  const roundOnce = async () => {
    if (!ensure()) return;
    let r = readMarks(store);
    if (!r) return;
    const t = now();
    // An owed folder not tidied within a week is let go of (the daily pass reaches its files anyway).
    if (r.owed.some((o) => t - o.at > OWED_DAYS_MS)) change((x) => (x ? { ...x, owed: x.owed.filter((o) => t - o.at <= OWED_DAYS_MS) } : undefined));
    void drain();
    const diskBack = r.phase === 'idle' && (r.awayFolders ?? []).some((f) => ctx.there(f) === true);
    const daily = r.phase === 'idle' && !!r.lastWhole && t - r.lastWhole.at >= DAILY_MS;
    if (r.phase === 'idle' && !r.owed.length && !diskBack && !daily) return;
    const g = await gateNow();
    if (g.why && !onlyItsFolder(g)) return void noteWaiting(g.why);
    // The wait is over: from here the pass moves again (a slow read of the lists is not "a pass that does not move").
    change((x) => (x && x.phase === 'running' && x.waiting && x.waiting.why !== 'list' && x.waiting.why !== 'disk' ? { ...x, waiting: undefined, movedAt: now() } : undefined));
    for (const o of readMarks(store)?.owed ?? []) {
      // The folder's pass asks the gates itself; a folder that was held, or has a file left for later, stays owed.
      kept.delete(o.folder);
      // Its disk is away, or cannot be asked: that tells nothing of its files (rule 6). It stays owed, within its week.
      if (ctx.there(o.folder) !== true) continue;
      const end = (await allKnown(o.folder)) ? ('done' as const) : await tidy(o.why ?? 'writer', o.kind, o.folder, true).catch(() => 'failed' as const);
      // Taken off the list only now, after its tidy ended (a restart in the middle leaves it owed).
      if (end !== 'failed' && !kept.has(o.folder)) change((x) => (x ? { ...x, owed: x.owed.filter((y) => y.folder !== o.folder) } : undefined));
      if (end === 'held') {
        // Held for this folder alone (what plays now is in it): the others go on. Held by any other gate: not now.
        const again = await gateNow();
        if (again.why && !onlyItsFolder(again)) return void saveKnown();
      }
    }
    saveKnown();
    // (During a viewing the whole pass below waits at its own first look at the gates: it reads every file.)
    r = readMarks(store);
    if (!r) return;
    // A pass that waits for a silent disk: tried at every round for ten minutes, then once in half an hour (never a
    // tight loop on a disk that hangs). The note is renewed meanwhile, so the card and State now say why.
    if (r.phase === 'running' && r.waiting?.why === 'disk' && t - r.waiting.since > DISK_EAGER_MS && t - (r.diskTriedAt ?? 0) < DISK_RETRY_MS) return void noteWaiting('disk');
    if (r.phase === 'idle' && (diskBack || daily)) change((x) => (x && x.phase === 'idle' && x.mode === readMarksMode(store) ? newPass(x.mode, diskBack ? 'disk' : 'daily', x) : undefined));
    await pass();
    void drain();
  };

  // One round at a time; one asked for while another runs is run once more after it (rule 4).
  let running: Promise<void> | null = null;
  let again = false;
  const round = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await roundOnce().catch((err) => ctx.log(`Hebrew punctuation marks: a round failed: ${err}`));
      } while (again);
    })().finally(() => (running = null));
    return running;
  };

  /**
   * The net under the folder's own passes: what the engine wrote by itself lately (a download, an upgrade, a re-time,
   * a translation). Every row of its history that names an `.srt` file, first 100 rows per kind: the folder is
   * tidied, and Plex is asked only when a file was written. The gates are asked once, and again every 20 folders.
   */
  const sweep = async () => {
    let g = await gateNow();
    if (g.why && !onlyItsFolder(g)) return;
    const b = ctx.bazarr();
    let n = 0;
    for (const [kind, p] of [['movie', '/movies/history?start=0&length=100'], ['tv', '/episodes/history?start=0&length=100']] as const) {
      // A history that was not read told nothing: this kind waits for the next sweep.
      const h = await b.get<{ data?: Hist[] }>(p, MARKS_READ_MS).catch(() => null);
      const rows = isObject(h) && Array.isArray(h.data) ? h.data : [];
      if (isObject(h) && Array.isArray(h.data)) ctx.historyRead?.(kind, h.data);
      // Only rows not seen by an earlier sweep send it to a folder: a sweep with nothing new in the engine's history
      // wakes no disk, also after a restart of Core (the rows seen are kept). The engine numbers no row: a row is
      // known by its kind, its act, its file and its written time; the "… minutes ago" text is not part of it, since
      // it changes by itself (a row with only that would be new at every sweep).
      const fresh = new Map<string, string[]>();
      for (const x of rows) {
        if (!isObject(x) || typeof x.subtitles_path !== 'string' || !/\.srt$/i.test(x.subtitles_path)) continue;
        const sig = keyOf(`${kind}|${typeof x.parsed_timestamp === 'string' ? x.parsed_timestamp : ''}|${String(x.action ?? '')}|${x.subtitles_path}`);
        if (seen().has(sig)) continue;
        const folder = dirOf(x.subtitles_path);
        fresh.set(folder, [...(fresh.get(folder) ?? []), sig]);
      }
      for (const [f, sigs] of fresh) {
        if (++n % BATCH === 0) {
          g = await gateNow();
          if (g.why && !onlyItsFolder(g)) return void saveKnown();
        }
        if (ctx.stopped()) return void saveKnown();
        // The folder of what plays now: owed to the round, which does it once the viewing ends; its rows stay unseen.
        if (heldHere(g, f)) {
          owe(kind, f, 'sweep');
          continue;
        }
        // A folder whose disk is away tells nothing: its rows are not "seen", and the next sweep comes back to them.
        if (ctx.there(f) !== true) continue;
        const end = (await allKnown(f)) ? 'done' : await tidy('sweep', kind, f, true, true).catch(() => 'failed' as const);
        // A row is "seen" once its folder was dealt with (a folder left for later is owed to the round by then).
        if (end !== 'failed' && end !== 'held')
          for (const sig of sigs) {
            seen().add(sig);
            seenChanged = true;
          }
      }
      // Bounded: the oldest go (a Set keeps the order things were put in).
      while (seen().size > SWEPT_MAX) seen().delete(seen().values().next().value!);
    }
    if (seenChanged)
      try {
        store.set(MARKS_SWEPT_KEY, [...seen()]);
        seenChanged = false;
      } catch (err) {
        ctx.log(`Hebrew punctuation marks: the history rows already seen could not be saved: ${err}`);
      }
    saveKnown();
  };
  /** The history holds 100 rows a kind; three times that is kept, as hashes (no path is stored). */
  const SWEPT_MAX = 600;
  let seenRows: Set<string> | null = null;
  let seenChanged = false;
  const seen = () => {
    if (!seenRows) {
      const stored = store.get<string[]>(MARKS_SWEPT_KEY);
      seenRows = new Set(Array.isArray(stored) ? stored.filter((x) => typeof x === 'string').slice(-SWEPT_MAX) : []);
    }
    return seenRows;
  };
  /**
   * Every Hebrew file of the folder that the last list named is as it was when judged, and the folder holds no other
   * file by a Hebrew name: nothing to read there. (A folder never judged, or with a file not yet known: false.)
   */
  const allKnown = async (folder: string): Promise<boolean> => {
    const hostFolder = place(folder);
    if (!hostFolder || ctx.there(folder) !== true) return false;
    const names = await inTime(fsp.readdir(hostFolder));
    if (!names) return false;
    const mode = readMarksMode(store);
    let any = false;
    for (const name of names.filter(hebrewSrtName)) {
      const p = `${folder}/${name}`;
      if (notHebrew.has(p)) continue;
      any = true;
      const was = await knownAs(p, path.join(hostFolder, name), mode);
      if (!was || was === LATE) return false;
    }
    return any;
  };

  /** The owner's switch: the mode saved, the pass saved as running (rule 1), the round woken; answered at once. */
  const setMode = (mode: MarksWant): { ok: boolean; already?: boolean } => {
    const cur = readMarks(store);
    if (readMarksMode(store) === mode && cur?.mode === mode) return { ok: true, already: true };
    try {
      store.set(MARKS_MODE_KEY, mode);
    } catch (err) {
      ctx.log(`Hebrew punctuation marks: the mode could not be saved: ${err}`);
      return { ok: false };
    }
    if (!change((r) => newPass(mode, r ? 'mode' : 'first', r))) return { ok: false };
    void round().catch(() => {});
    return { ok: true };
  };

  /** What the Settings card is told. */
  const view = () => {
    const r = readMarks(store);
    const mode = readMarksMode(store);
    const running = !r || r.phase === 'running' || r.mode !== mode;
    const t = now();
    const waiting = running && r?.waiting && t - r.waiting.seenAt < WAIT_FRESH_MS ? (r.waiting.why === 'list' && r.waiting.short?.length ? 'short' : r.waiting.why) : null;
    const last = !running && r?.lastWhole?.mode === mode ? r.lastWhole : null;
    return {
      mode,
      phase: running ? ('running' as const) : ('idle' as const),
      done: running ? (r?.done ?? 0) : null,
      total: running ? (r?.total ?? null) : null,
      waiting,
      // `files`: files that hold Hebrew lines and are as the mode wants them; a file with nothing to mark is not among them.
      last: last
        ? { at: last.at, listed: last.total, files: last.counts.changed + last.counts.alreadyRight, skipped: last.counts.skippedOdd + last.counts.skippedNotUtf8, away: last.counts.diskAway, failed: last.counts.failed, later: last.counts.later }
        : null,
    };
  };

  ctx.app.get('/api/subtitles/marks', async () => view());
  ctx.app.post<{ Body: { mode?: string } | undefined }>('/api/subtitles/marks', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'wrap' && mode !== 'off') return reply.code(400).send({ error: 'bad_mode' });
    const r = setMode(mode);
    if (!r.ok) return reply.code(500).send({ error: 'marks_not_saved' });
    return { ...r, ...view() };
  });

  /** The timers: begun once Core is ready, ended when it closes. */
  const timers: NodeJS.Timeout[] = [];
  const start = () => {
    const bg = (fn: () => Promise<void>) => () => void fn().catch((err) => ctx.log(`Hebrew punctuation marks: ${err}`));
    timers.push(setTimeout(bg(round), MARKS_ROUND_MS).unref(), setInterval(bg(round), MARKS_ROUND_MS).unref());
    timers.push(setTimeout(bg(sweep), MARKS_ROUND_MS).unref(), setInterval(bg(sweep), SWEEP_MS).unref());
  };
  ctx.app.addHook('onReady', async () => start());
  ctx.app.addHook('onClose', async () => {
    for (const t of timers) clearTimeout(t);
    if (soonTimer) clearTimeout(soonTimer);
  });

  /** For tests: until the line of scans has nothing more to ask, or stopped. */
  const scansSettled = async () => {
    while (draining) await draining;
  };
  return { fixAndScan, scanOnly: scans0.scanOnly, owe, look, round, sweep, setMode, view, scansSettled, scansWaiting: () => scanList().length, stats: () => ({ ...stats }) };
}
