import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import { TRIAL_KEY, TRIAL_MAX_BYTES, VARIANTS, decodeStrict, isTrialName, oddFile, readTrial, tempNameOf, trialFileName, trialLabel, withLabel, writeVariant, writeWhole, type Counts, type TrialRecord, type Variant } from '../engines/rtltrial.ts';

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Sub = { code2: string; path: string | null; forced?: boolean; hi?: boolean };
type List = { data: { path?: string; subtitles?: Sub[] }[] };

/** What the trial needs of the subtitle routes (routes/subtitles.ts fills it in; tests replace `write`). */
export interface TrialCtx {
  app: FastifyInstance;
  stack: Pick<StackManager, 'bazarr'>;
  store: Store;
  /** Subtitles stopped on purpose (a library copy, a disk switch, Stop everything): the code, or null. */
  paused: () => string | null;
  /** Whether the disk of a folder (as the engines see it) is there on the Mac; null: it cannot be told. */
  folderThere: (containerFolder: string) => boolean | null;
  /** The same place as the Mac names it; null: no library folder set. */
  hostPath: (containerPath: string) => string | null;
  /**
   * Whether a folder (as the engines see it) is on a disk of the library's list at all: false when it maps to no disk
   * of the list (a disk taken out of the library), null when it cannot be told (no library folder set). Not the same
   * as "away": a disk of the list that is not connected is still of the list.
   */
  inLibrary?: (containerFolder: string) => boolean | null;
  /** The time now (tests move it). */
  now?: () => number;
  /**
   * Plex asked to scan one folder, and nothing else. Never the scan the other subtitle routes use: that one first
   * runs the older right-to-left fix over every Hebrew file of the folder, and the trial changes no existing file.
   */
  askPlexScan?: (kind: 'movie', containerFolder: string) => Promise<void>;
  write?: (file: string, text: string) => void;
  /** One file deleted (tests replace it: a disk that refuses cannot be made on the test machine). */
  unlink?: (file: string) => void;
  log?: (line: string) => void;
}

/** The title's list is read once, with this limit: the whole request ends well within a tunnel's 100 s. */
const LIST_LIMIT_MS = 10_000;
/** A writing that was cut is cleaned up when Core has started, and looked at again this often until it is. */
const CLEAN_EVERY_MS = 60_000;
/** The longest name a file may have in a folder of the Mac's disks, in bytes. */
const NAME_MAX_BYTES = 255;
const folderOf = (p: string) => p.replace(/\/[^/]*$/, '');
const nameOf = (p: string) => p.replace(/^.*\//, '');
/** Errors of a delete that mean "no such file": gone, a name the disk cannot hold, a folder that is not one. */
const NOT_THERE = ['ENOENT', 'ENAMETOOLONG', 'ENOTDIR'];
/** Errors of a delete that mean the system will not allow it: a disk that is read-only, a file that may not be touched. */
const REFUSED = ['EACCES', 'EPERM', 'EROFS'];
/** While a cut writing cannot be cleaned, the minute's tick says so in the log this often. */
const SAY_EVERY_MS = 3600_000;
type End = 'done' | 'away' | 'refused' | 'failed';

/**
 * The punctuation trial (docs/STATE-MACHINES.md 9.21): four extra Hebrew subtitle files beside one film's video,
 * and their removal. One trial at a time, kept in the record `subtitles.rtlTrial`, which is saved before the first
 * file is written and names every file, so whatever happens the files can be found and removed. After the one read
 * of the engine's list nothing here waits: the record and the files are written in one go, so a second tap or a
 * second device finds the record there.
 */
export function rtlTrialRoutes(ctx: TrialCtx) {
  const { app, store } = ctx;
  const write = ctx.write ?? writeWhole;
  const log = ctx.log ?? ((line: string) => app.log.info(line));
  const scan = (folder: string) => {
    if (ctx.askPlexScan) void ctx.askPlexScan('movie', folder).catch(() => {});
  };
  const listOf = (id: number) => ctx.stack.bazarr().get<List>(`/movies?radarrid[]=${id}`, LIST_LIMIT_MS).catch(() => null);
  /** What a window is told: the title, since when, and the four names in the order of their letters. */
  const viewOf = (r: TrialRecord) => ({
    kind: r.kind,
    id: r.id,
    at: r.at,
    state: r.state,
    files: r.files.filter((f) => isTrialName(nameOf(f))).map((f) => {
      const v = VARIANTS.find((x) => nameOf(f).endsWith(`.${trialLabel(x.letter)}.he.srt`))!;
      return { letter: v.letter, label: trialLabel(v.letter), name: nameOf(f) };
    }),
  });

  const now = ctx.now ?? (() => Date.now());
  /** A folder that maps to no disk of the library's list (never said of one that merely cannot be told). */
  const outOfLibrary = (folder: string) => !!ctx.inLibrary && ctx.inLibrary(folder) === false;
  /** One file deleted, if it is there as a plain file (never a link, never a folder). `refused`: the system will not allow it; `failed`: anything else. */
  const deletePlain = (host: string): 'deleted' | 'none' | 'refused' | 'failed' => {
    try {
      if (!fs.lstatSync(host).isFile()) return 'none';
      (ctx.unlink ?? fs.unlinkSync)(host);
      return 'deleted';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      return NOT_THERE.includes(code) ? 'none' : REFUSED.includes(code) ? 'refused' : 'failed';
    }
  };
  /**
   * Deletes trial files of one folder, each with the temporary name it may have been left under. Only a path whose
   * name is a trial file's name, that is written without `..`, and that is in `folder`; only with the folder's disk
   * there, asked right before each delete with nothing awaited in between (a path whose disk is away is a folder on
   * the Mac's own disk). A file already gone is fine; a path that maps to no place on the Mac is skipped. `away`: the
   * disk is not there, or it cannot be told; `refused`: the system would not delete a file (a read-only disk);
   * `failed`: a delete failed some other way.
   */
  const deleteIn = (folder: string, paths: string[]): { removed: number; end: End } => {
    let removed = 0;
    let worst: End = 'done';
    for (const f of paths) {
      if (!isTrialName(nameOf(f)) || path.posix.normalize(f) !== f || folderOf(f) !== folder) {
        log('Subtitle trial: a recorded path is not a trial file of the trial\'s folder and was left alone');
        continue;
      }
      if (ctx.folderThere(folder) !== true) return { removed, end: 'away' };
      const host = ctx.hostPath(f);
      if (!host) continue;
      const did = deletePlain(host);
      if (did === 'deleted') removed++;
      for (const d of [did, deletePlain(tempNameOf(host))]) if (d === 'refused' || (d === 'failed' && worst === 'done')) worst = d;
    }
    return { removed, end: worst };
  };
  /**
   * The files of a record, for the code that cannot ask the engine (the tick, a start's own take-back): those in the
   * folder of its first file, and only when that is the folder the start itself recorded for the film. `strange`: it
   * is not (a record changed by hand): nothing is deleted here, and Remove, which asks the engine, decides.
   */
  const removeFiles = (r: TrialRecord): { removed: number; end: End | 'strange' } => {
    if (!r.files[0]) return { removed: 0, end: 'done' };
    if (r.folder && folderOf(r.files[0]) !== r.folder) return { removed: 0, end: 'strange' };
    return deleteIn(folderOf(r.files[0]), r.files);
  };

  /**
   * A writing that was cut (a restart, a disk that dropped off) is taken back from its record: here, once Core has
   * started (the library's other disks are known by then), and again every minute until it could be done. Not while
   * subtitles are stopped on purpose, and not with the disk away: the record stays, and State now calls it out
   * after an hour. A written trial is the owner's to remove.
   */
  let saidAt = 0;
  const tick = () => {
    try {
      const cut = readTrial(store);
      if (cut?.state !== 'writing') return;
      const why = ctx.paused();
      const out = why ? null : removeFiles(cut);
      if (out?.end === 'done') {
        store.set(TRIAL_KEY, null);
        if (out.removed) scan(folderOf(cut.files[0]));
        log(`Subtitle trial: a writing that was cut was cleaned up (${out.removed} files removed)`);
        return;
      }
      // It goes on trying every minute; the log hears of it once an hour, with the reason.
      if (now() - saidAt < SAY_EVERY_MS) return;
      saidAt = now();
      const reason = why ? 'subtitles are stopped on purpose' : out!.end === 'away' ? 'its disk is not connected, or that cannot be told' : out!.end === 'strange' ? 'its record does not name the folder it was written in' : out!.end === 'refused' ? 'the system does not allow the files to be deleted (a read-only disk?)' : 'a delete failed';
      log(`Subtitle trial: a writing that was cut cannot be cleaned up now: ${reason}. It is tried again every minute; "Remove the trial files" in the film's subtitles window does it too.`);
    } catch (err) {
      app.log.warn(`Subtitle trial: a cut writing could not be cleaned up: ${err}`);
    }
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  app.addHook('onReady', async () => {
    tick();
    timer = setInterval(tick, CLEAN_EVERY_MS);
    timer.unref();
  });
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
  });

  app.get('/api/subtitles/trial', async () => {
    const r = readTrial(store);
    return { trial: r ? viewOf(r) : null };
  });

  app.post<{ Params: { kind: string; id: string } }>('/api/subtitles/:kind/:id/trial', async (req, reply) => {
    const id = Number(req.params.id);
    // Films only: a season's folder holds many videos, and how Plex pairs a labelled file with one of them is not known.
    if (req.params.kind !== 'movie') return reply.code(409).send({ error: 'trial_films_only' });
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_request' });
    const why = ctx.paused();
    if (why) return reply.code(503).send({ error: why });
    /** The record as it stands now, against this request: another title's refuses it, this title's written one answers it. */
    const settled = () => {
      const r = readTrial(store);
      if (!r) return null;
      if (r.id !== id) return reply.code(409).send({ error: 'trial_elsewhere', trial: viewOf(r) });
      if (r.state !== 'written') return null;
      // The scan is asked again: the first asking may have been lost, and asking twice costs nothing.
      if (r.files[0]) scan(folderOf(r.files[0]));
      return reply.send({ ok: true, already: true, trial: viewOf(r) });
    };
    const before = settled();
    if (before) return before;

    const list = await listOf(id);
    // The engine did not answer: that tells nothing of the title's files.
    if (!list) return reply.code(503).send({ error: 'engines_unavailable' });
    // From here to the answer nothing is awaited. What was read before the wait is read again.
    const stopped = ctx.paused();
    if (stopped) return reply.code(503).send({ error: stopped });
    const after = settled();
    if (after) return after;

    const video = list.data[0]?.path;
    // The title's own Hebrew file: never a file of a trial, also when the engine lists one.
    const own = (list.data[0]?.subtitles ?? []).filter((s) => s.code2 === 'he' && !!s.path && /\.srt$/i.test(s.path) && !isTrialName(nameOf(s.path)));
    const source = own.find((s) => !s.forced && !s.hi) ?? own[0];
    if (!video || !source?.path) return reply.code(404).send({ error: 'trial_no_hebrew' });
    const folder = folderOf(video);
    // Both disks: the one the Hebrew file is read from, and the one of the video's folder, where the files will stand.
    const sourceHost = ctx.folderThere(folderOf(source.path)) === true ? ctx.hostPath(source.path) : null;
    if (!sourceHost || ctx.folderThere(folder) !== true) return reply.code(409).send({ error: 'trial_disk_away' });

    // A writing of this title that was cut earlier and could not be cleaned then: its files go first, by its own
    // record (the video may have another name now, and nothing else would ever name them).
    const stale = readTrial(store);
    if (stale) {
      const out = removeFiles(stale);
      if (out.end === 'away') return reply.code(409).send({ error: 'trial_disk_away' });
      if (out.end === 'refused') return reply.code(409).send({ error: 'trial_remove_refused', trial: viewOf(stale) });
      if (out.end !== 'done') return reply.code(500).send({ error: 'trial_remove_failed', trial: viewOf(stale) });
      store.set(TRIAL_KEY, null);
    }

    const made = VARIANTS.map((v) => ({ letter: v.letter, file: `${folder}/${trialFileName(nameOf(video), v.letter)}` }));
    if (made.some((m) => Buffer.byteLength(nameOf(tempNameOf(m.file))) > NAME_MAX_BYTES)) return reply.code(409).send({ error: 'trial_name_too_long' });
    // A file that bears one of the names already is not of this trial (the record is empty now): it is somebody
    // else's, and is neither written over nor, later, deleted.
    const hosts = made.map((m) => ctx.hostPath(m.file));
    if (hosts.some((h) => !h)) return reply.code(409).send({ error: 'trial_disk_away' });
    if (hosts.some((h) => fs.lstatSync(h!, { throwIfNoEntry: false }))) return reply.code(409).send({ error: 'trial_name_taken' });

    let bytes: Buffer;
    try {
      // Before it is read: a file this large is no film's subtitle file.
      if (fs.statSync(sourceHost).size > TRIAL_MAX_BYTES) return reply.code(409).send({ error: 'trial_odd_file' });
      bytes = fs.readFileSync(sourceHost);
    } catch {
      return reply.code(409).send({ error: 'trial_unreadable' });
    }
    const text = decodeStrict(bytes);
    if (text == null) return reply.code(409).send({ error: 'trial_not_utf8' });
    // Before any way is written: the work on one file is bounded (engines/rtltrial.ts, `oddFile`).
    if (oddFile(text)) return reply.code(409).send({ error: 'trial_odd_file' });
    const ways = made.map((m) => ({ ...m, ...writeVariant(text, m.letter) }));
    // No Hebrew line in a cue: an empty file the engine made for a translation that has not ended, or not a subtitle file.
    if (!ways.some((m) => m.counts.changed + m.counts.left > 0)) return reply.code(409).send({ error: 'trial_empty' });

    const counts: Partial<Record<Variant, Counts>> = {};
    for (const m of ways) counts[m.letter] = m.counts;
    const record: TrialRecord = { kind: 'movie', id, at: now(), state: 'writing', folder, files: ways.map((m) => m.file), counts };
    // The intent first: whatever happens from here, the record names every file there can be.
    store.set(TRIAL_KEY, record);
    let wrote = 0;
    let failed: 'away' | 'name' | 'failed' | null = null;
    for (const m of ways) {
      // The disk is asked right before each file. No folder is ever made: a folder that is not there fails the write.
      const host = ctx.folderThere(folder) === true ? ctx.hostPath(m.file) : null;
      if (!host) {
        failed = 'away';
        break;
      }
      try {
        write(host, withLabel(m.text, m.letter));
        wrote++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? 'error';
        log(`Subtitle trial: a file could not be written (${code})`);
        failed = code === 'ENAMETOOLONG' ? 'name' : 'failed';
        break;
      }
    }
    if (failed) {
      // Nothing written: no record. Otherwise taken back at once when the disk allows it; when it does not, the
      // record stays, and Remove, the minute's tick or the next start finishes it.
      const back = wrote ? removeFiles(record) : { end: 'done' as const };
      if (back.end === 'done') store.set(TRIAL_KEY, null);
      if (back.end === 'away') return reply.code(409).send({ error: 'trial_disk_dropped' });
      if (failed === 'away') return reply.code(409).send({ error: 'trial_disk_away' });
      if (failed === 'name') return reply.code(409).send({ error: 'trial_name_too_long' });
      return reply.code(500).send({ error: 'trial_write_failed' });
    }
    const done: TrialRecord = { ...record, state: 'written' };
    store.set(TRIAL_KEY, done);
    log(`Subtitle trial: ${ways.length} files written for movie:${id}`);
    scan(folder);
    return { ok: true, trial: viewOf(done) };
  });

  app.post('/api/subtitles/trial/remove', async (_req, reply) => {
    const why = ctx.paused();
    if (why) return reply.code(503).send({ error: why });
    const r = readTrial(store);
    if (!r) return { ok: true, already: true, removed: 0 };

    // Where the film is now, by the engine: the record's own word of its folder is not taken alone (a record can be
    // changed by hand), and a folder that got another name is found this way. Not answered: nothing is known, so
    // nothing is deleted and the record stays.
    const list = await listOf(r.id);
    if (!list) return reply.code(503).send({ error: 'engines_unavailable', trial: viewOf(r) });
    // After the wait everything is read again: the gate, and whether this is still the trial that was looked at.
    const stopped = ctx.paused();
    if (stopped) return reply.code(503).send({ error: stopped });
    const again = readTrial(store);
    if (!again) return { ok: true, already: true, removed: 0 };
    if (again.id !== r.id || again.at !== r.at || again.state !== r.state) return reply.code(409).send({ error: 'trial_changed', trial: viewOf(again) });

    const video = list.data[0]?.path;
    const present = video ? folderOf(video) : null;
    const first = r.files[0] ? folderOf(r.files[0]) : null;
    /** One folder's share of the work; an answer to send when it could not be done and the record must stay. */
    let removed = 0;
    const scanned: string[] = [];
    const clean = (folder: string, paths: string[]) => {
      // A folder on no disk of the library's list (a disk taken out of the library) holds nothing Core can reach:
      // that is "not found", not "the disk is away", or the record could never be let go of.
      if (outOfLibrary(folder)) return null;
      const out = deleteIn(folder, paths);
      removed += out.removed;
      if (out.removed) scanned.push(folder);
      if (out.end === 'away') return reply.code(409).send({ error: 'trial_disk_away', trial: viewOf(r) });
      if (out.end === 'refused') return reply.code(409).send({ error: 'trial_remove_refused', trial: viewOf(r) });
      if (out.end === 'failed') return reply.code(500).send({ error: 'trial_remove_failed', trial: viewOf(r) });
      return null;
    };
    // The record's own paths, only when its first one is in the film's folder: the present one, or the one the start
    // itself wrote down. Anything else is not this film's, and is not touched.
    if (first && (first === present || first === r.folder)) {
      const stop = clean(first, r.files);
      if (stop) return stop;
    } else if (first) log('Subtitle trial: the record\'s files are not in the film\'s folder; they were left alone');
    // None was there, and the film is in another folder now (it got another name or place, and its files went with
    // it): the record's own four names are looked for there. Never names made from the video's present name: files
    // that bear those and are not of the record are somebody else's.
    if (!removed && present && present !== first) {
      const stop = clean(present, r.files.map((f) => `${present}/${nameOf(f)}`));
      if (stop) return stop;
    }
    for (const folder of scanned) scan(folder);
    // Found or not, the record has nothing more to say.
    store.set(TRIAL_KEY, null);
    // A writing of which nothing is there wrote nothing: that is no "could not find".
    const found = removed > 0 || r.state !== 'written';
    log(`Subtitle trial: ${found ? `removed (${removed} files)` : 'its files were found neither where the record said nor in the film\'s present folder'}`);
    return { ok: true, removed, found };
  });

  return { tick };
}
