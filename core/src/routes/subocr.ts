/**
 * The machine that reads a film's built-in English picture subtitles as text, or its Hebrew ones for an offline copy
 * whose film has no English pictures (docs/STATE-MACHINES.md 9.27, K20; the record
 * and its plain parts are engines/subocr.ts). One reading at a time, a step at a time, under one flight: the next step
 * of the oldest reading that has not ended. Each phase is saved before its work begins, so a restart of CineHarbor
 * carries on from the phase it was in (the reader's runs are kept in its work folder, so a cut reading goes on where it
 * stopped). It waits while somebody watches, while subtitles are stopped on purpose, and while the film's disk is away.
 *
 * Where things are: the work folder is CineHarbor's own (`root`, on the Mac's own disk; the subtitle engine sees it at
 * `containerRoot`). The picture track is taken out of the film by ffmpeg in the subtitle engine's container (which
 * sees the film); the pictures are read by Tesseract in a container of its own; the one file written beside the film is
 * `<video>.en.srt`, never over a file of that name.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { readPgs, toPgm, type PgsPicture } from '../engines/pgs.ts';
import { cleanCue, cleanHebrewCue, noCounts } from '../engines/ocrclean.ts';
import { markText, type MarksWant } from '../engines/rtl.ts';
import { englishFileFor } from '../engines/subextract.ts';
import {
  BATCH, BATCH_LIMIT_MS, BUILD_LIMIT_MS, EXTRACT_LIMIT_MS, FILM_LIMIT_MS, LOOK_LIMIT_MS, MAX_CUTS, MAX_FAILS, MIN_PICTURES, OCR_CONTAINER, READER_DOCKERFILE, READER_IMAGE, READER_KEY, SELF_TEST_LIMIT_MS, STEP_LIMIT_MS, WAIT_LIMIT_MS,
  changeOcr, checkArgs, shalomPgm, extractArgs, filmCompare, filmPacketsArgs, filmStarts, filmStartsArgs, filmVerdict, filmWindows, type FilmEvidence, helloPgm, selfCheck, selfTestArgs, filmDurationMs, ocrEnded, ocrLookArgs, pictureTrackList, progressOutMs, OCR_VERSION, plainFailure, readOcr, readPages, readerArgs, srtOf, workName,
  type OcrCounts, type OcrEntry, type OcrLang,
} from '../engines/subocr.ts';

/** The language of a reading (English when it says none). */
const langOf = (e: Pick<OcrEntry, 'lang'>): OcrLang => e.lang ?? 'en';
/** The file a reading writes beside the film: `<video>.en.srt`, or `<video>.he.srt` for a Hebrew reading. */
const sideFileFor = (video: string, lang: OcrLang) => (lang === 'he' ? `${video.replace(/\.[^./]*$/, '')}.he.srt` : englishFileFor(video));
const LANG_WORD: Record<OcrLang, string> = { en: 'English', he: 'Hebrew' };

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Kind = 'movie' | 'episode';
type Item = { path?: string; subtitles?: { code2: string; path: string | null; forced?: boolean; file_size?: number }[] };

/** What the hand-over to the translation answered; `not_now`: subtitles are stopped (it is tried again at the next turn). */
export type HandOver = 'asked' | 'in_line' | 'no_key' | 'hebrew_present' | 'hebrew_kept' | 'file_there' | 'not_now';

export interface OcrCtx {
  app: FastifyInstance;
  store: Store;
  /** Subtitles stopped on purpose: the code, or null. */
  paused: () => string | null;
  /** Somebody watches (Viewing mode); null when it cannot be told (then nothing heavy is begun). */
  watching: () => boolean | null;
  /** Whether a folder (as the engines see it) is on a disk that is there; null when it cannot be told. */
  folderThere: (containerFolder: string) => boolean | null;
  /** The title as the subtitle engine lists it; null when it did not answer. */
  readItem: (kind: Kind, id: number) => Promise<Item | null>;
  /** A command in the subtitle engine's container. */
  exec: (args: string[], limitMs: number) => Promise<string>;
  /** A docker command on the Mac (the reader's own container). */
  docker: (args: string[], limitMs: number) => Promise<string>;
  /** CineHarbor's work folder on the Mac, and the same folder as the subtitle engine's container sees it. */
  root: string;
  containerRoot: string;
  /** The English file is written: the translation is asked (routes/subtitles.ts owns that record). */
  handOver: (e: OcrEntry) => Promise<HandOver>;
  /** The English file was written beside the film (its path as the engines see it, its size and hash): the film's own times. */
  wroteBeside?: (containerPath: string, bytes: number, sha1: string) => void;
  /** The hash of the file CineHarbor itself wrote at that path before (a reading of before), when it was one of ours. */
  ownHash?: (containerPath: string) => string | null;
  /** A listed file of that path and size is one CineHarbor made from the film (the reading may replace it). */
  isOwn?: (containerPath: string, size: number | null) => boolean;
  /** A reading ended failed: the translation waiting for it is told at once (not at its line's next turn). */
  onFail?: () => void;
  /** How often a running step looks whether it must stop (a viewing begun, subtitles stopped); tests make it short. */
  watchEveryMs?: number;
  /**
   * A Hebrew file was written beside the film (K20): the subtitle engine and Plex are asked to look at its folder (as
   * engines see it). Best effort; no translation follows that would do it.
   */
  madeHebrew?: (e: OcrEntry, containerFolder: string) => void;
  /** The owner's direction marks of Hebrew files (9.22): a Hebrew file read is written with them. Not given: `wrap`. */
  marks?: () => MarksWant;
}

/** What the window and Home are told of a reading. */
export interface OcrView {
  state: 'none' | OcrEntry['phase'];
  percent: number | null;
  held: OcrEntry['held'] | null;
  reason: string | null;
  words: string | null;
  handed: OcrEntry['handed'] | null;
  lines: number | null;
  /** The English file made by this reading is kept in CineHarbor's folder (it can be downloaded). */
  file: boolean;
  askedAt: number | null;
  /**
   * The step the window's card shows, how far that step is (null: not known yet), since when it runs, an estimate of the
   * time it still takes (null: not known yet), and since when it waits when it waits. `translate` is filled in by the
   * routes (the translation this reading asked); here it is never more than `clean`.
   */
  step: 'wait' | 'extract' | 'read' | 'clean' | 'translate' | null;
  stepPercent: number | null;
  since: number | null;
  etaMs: number | null;
  heldSince: number | null;
  /** The film's English picture tracks (best first), the one read, and whether it was read by an older reader. */
  tracks?: OcrEntry['tracks'];
  track?: number | null;
  older?: boolean;
  /** `he`: the film's Hebrew pictures are read (no translation follows). */
  lang?: 'he';
}

/** Thrown inside a step that must stop for a viewing or a stop of subtitles: not a failure. */
class Stopped extends Error {
  constructor(readonly why: 'watching' | 'paused') {
    super(`stopped: ${why}`);
  }
}

export function ocrMachine(ctx: OcrCtx) {
  const { app, store } = ctx;
  const log = (m: string) => app.log.info(`Subtitles reading: ${m}`);
  const entries = () => readOcr(store);
  const entryOf = (key: string) => entries()[key] ?? null;
  /** A background write: one that fails is said in the log and is false (an intent not saved is not acted on). */
  const write = (key: string, change: (e: OcrEntry | null) => OcrEntry | null | undefined) => {
    try {
      changeOcr(store, key, change);
      return true;
    } catch (err) {
      app.log.warn(`Subtitles reading: the record of ${key} could not be written: ${err}`);
      return false;
    }
  };
  const live = () =>
    Object.entries(entries())
      .filter(([, e]) => !ocrEnded(e))
      // Oldest first; two asked in the same millisecond by their keys, so the turn is the same in every step and every look.
      .sort(([ka, a], [kb, b]) => a.askedAt - b.askedAt || (ka < kb ? -1 : ka > kb ? 1 : 0));
  const work = (key: string) => path.join(ctx.root, workName(key));
  const inside = (key: string, file: string) => `${ctx.containerRoot}/${workName(key)}/${file}`;
  /** Read again: the same reading, in the same phase it was in when the step began (rule 3). */
  const same = (key: string, e: OcrEntry) => {
    const x = entryOf(key);
    return !!x && x.askedAt === e.askedAt && x.phase === e.phase && !ocrEnded(x);
  };
  const fail = (key: string, e: OcrEntry, reason: string, words?: string) => {
    const at = Date.now();
    const ok = write(key, (x) => (x && x.askedAt === e.askedAt && !ocrEnded(x) ? { ...x, phase: 'failed', phaseAt: at, endedAt: at, reason, words: words?.slice(0, 300), held: undefined, heldAt: undefined } : undefined));
    log(`${key} ended: ${reason}${words ? ` (${words})` : ''}`);
    clearWork(key, false);
    ctx.onFail?.();
    return ok;
  };
  /** Holds a reading where it is, with why (said once in the log). False when it was not written. */
  const hold = (key: string, e: OcrEntry, why: NonNullable<OcrEntry['held']>) => {
    if (e.held !== why) log(`${key} waits (${why})`);
    return write(key, (x) => (x && x.askedAt === e.askedAt && !ocrEnded(x) ? (x.held === why ? undefined : { ...x, held: why, heldAt: Date.now() }) : undefined));
  };
  const free = (key: string, e: OcrEntry) => (e.held ? write(key, (x) => (x && x.askedAt === e.askedAt && x.held ? { ...x, held: undefined, heldAt: undefined } : undefined)) : true);
  /** The work folder emptied: all of it, or all but the English file made (kept to be downloaded). */
  const clearWork = (key: string, keepFile: boolean) => {
    try {
      const dir = work(key);
      if (!fs.existsSync(dir)) return;
      for (const f of fs.readdirSync(dir)) if (!(keepFile && f === 'out.srt')) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      if (!keepFile) fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      app.log.warn(`Subtitles reading: the work folder of ${key} could not be emptied: ${err}`);
    }
  };

  // Phases found running when CineHarbor starts were cut by its restart: counted, and carried on at the next turn.
  for (const [key, e] of live())
    if (e.phase === 'extract' || e.phase === 'ocr' || e.phase === 'clean') {
      write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === e.phase ? { ...x, cuts: (x.cuts ?? 0) + 1 } : undefined));
      log(`${key} was cut in its phase "${e.phase}" by a restart of CineHarbor: it goes on`);
    }

  /**
   * Runs `work` while looking every few seconds whether it must stop: a viewing begun, or subtitles stopped on purpose.
   * Then `stop` ends the running tool (best effort) and the step throws `Stopped`: the reading waits, in its phase.
   */
  const watched = async <T>(run: Promise<T>, stop: () => Promise<unknown>, tick?: () => void): Promise<T> => {
    let why: 'watching' | 'paused' | null = null;
    const timer = setInterval(() => {
      if (why) return;
      try {
        tick?.();
      } catch {
        // Only the window's percent: the work goes on.
      }
      why = ctx.paused() ? 'paused' : ctx.watching() !== false ? 'watching' : null;
      if (why) void stop().catch(() => {});
    }, ctx.watchEveryMs ?? 10_000);
    timer.unref?.();
    try {
      const v = await run;
      if (why) throw new Stopped(why);
      return v;
    } catch (err) {
      if (why) throw new Stopped(why);
      throw err;
    } finally {
      clearInterval(timer);
    }
  };

  /** Asks for a reading. A live one of this title is that one; otherwise a new one waits its turn. */
  const ask = (a: { kind: Kind; id: number; title: string; page: string | null; by: OcrEntry['by']; track?: number; again?: boolean; lang?: OcrLang }): OcrEntry | null => {
    const key = `${a.kind}:${a.id}`;
    let out: OcrEntry | null = null;
    const now = Date.now();
    write(key, (x) => {
      if (x && !ocrEnded(x)) return void (out = x);
      return (out = { kind: a.kind, id: a.id, title: a.title.slice(0, 200), page: a.page, by: a.by, ...(a.lang === 'he' ? { lang: 'he' as const } : {}), askedAt: now, phase: 'waiting', phaseAt: now, ...(a.track != null ? { wanted: a.track } : {}), ...(a.again ? { again: true } : {}) });
    });
    if (out && (out as OcrEntry).askedAt === now) {
      log(`${key} asked (${a.by === 'hand' ? 'by a tap' : a.by === 'flight' ? 'for an offline copy whose subtitles inside the film are pictures' : 'by a translation whose English subtitles are pictures'})${a.lang === 'he' ? ': its Hebrew pictures' : ''}`);
      clearWork(key, false);
    }
    arm();
    void kick();
    return out;
  };

  /** Waiting: the film's tracks are looked at, and the first picture track is taken out of it (the intent saved first). */
  const begin = async (key: string, e: OcrEntry): Promise<boolean> => {
    const item = await ctx.readItem(e.kind, e.id);
    if (!same(key, e)) return true;
    if (!item) return hold(key, e, 'engine') && false;
    const video = item.path;
    if (!video) return fail(key, e, 'no_video', 'the subtitle engine names no video for this title');
    // A text file of the language read is there: nothing to read, unless it is the one a reading of ours wrote (read again).
    const lang = langOf(e);
    const code = lang === 'he' ? 'he' : 'en';
    const present = (item.subtitles ?? []).some((s) => s.code2 === code && !s.forced && !!s.path && /\.srt$/i.test(s.path) && (s.file_size ?? 2000) >= 2000 && !ctx.isOwn?.(s.path, s.file_size ?? null));
    if (present) return fail(key, e, lang === 'he' ? 'hebrew_present' : 'english_present');
    const there = ctx.folderThere(video.replace(/\/[^/]*$/, ''));
    if (there !== true) return hold(key, e, 'disk') && false;
    let tracks: number[];
    let durationMs = e.durationMs ?? null;
    let infos = e.tracks;
    if (e.next) tracks = e.next;
    else {
      try {
        const look = await ctx.exec(ocrLookArgs(video), LOOK_LIMIT_MS);
        infos = pictureTrackList(look, lang);
        // The track the owner chose, when it is one of them; else the best first.
        tracks = e.wanted != null && infos.some((t) => t.index === e.wanted) ? [e.wanted] : infos.map((t) => t.index);
        durationMs = filmDurationMs(look);
      } catch (err) {
        if (!same(key, e)) return true;
        return countFail(key, e, plainFailure('the look at the film’s tracks (ffprobe)', err));
      }
    }
    if (!same(key, e)) return true;
    if (!tracks.length) return fail(key, e, e.next ? 'no_pictures' : 'no_picture_track');
    // The reader proven before the film is read for tens of minutes (a reader that cannot start fails every film).
    if (!(await ensureReader(key, e))) return false;
    if (!same(key, e)) return true;
    // Building the reader can take minutes: a viewing or a stop begun meanwhile is honoured before the film is read.
    if (ctx.paused()) return hold(key, e, 'paused') && false;
    if (ctx.watching() !== false) return hold(key, e, 'watching') && false;
    const [track, ...next] = tracks;
    const runAt = Date.now();
    if (!write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'waiting' ? { ...x, phase: 'extract', phaseAt: runAt, track, next, runAt, tracks: infos, durationMs: durationMs ?? undefined, outMs: undefined, held: undefined, heldAt: undefined, fails: 0 } : undefined))) return false;
    log(`${key}: the ${LANG_WORD[lang]} picture track 0:${track} is taken out of the film`);
    return true;
  };

  /** A step that failed: tried again at the next turn, and after three in a row the reading ends. */
  const countFail = (key: string, e: OcrEntry, words: string): boolean => {
    const n = (e.fails ?? 0) + 1;
    if (n >= MAX_FAILS) return fail(key, e, 'step_failed', words);
    log(`${key}: ${words}; tried again (${n} of ${MAX_FAILS})`);
    write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === e.phase ? { ...x, fails: n } : undefined));
    return false;
  };

  /** Extract: ffmpeg writes the track into the work folder (a part file of this run, then its name); then the pictures are made. */
  const extract = async (key: string, e: OcrEntry): Promise<boolean> => {
    const item = await ctx.readItem(e.kind, e.id);
    if (!same(key, e)) return true;
    if (!item?.path) return hold(key, e, 'engine') && false;
    const video = item.path;
    if (ctx.folderThere(video.replace(/\/[^/]*$/, '')) !== true) return hold(key, e, 'disk') && false;
    const dir = work(key);
    try {
      clearWork(key, false);
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      return countFail(key, e, `the work folder could not be made: ${err}`);
    }
    const part = inside(key, `track-${e.runAt}.sup.part`);
    // An extraction left running by a cut run (its own `timeout` ends it too): ended first, so two never read the film.
    await ctx.exec(['pkill', '-KILL', '-f', `${ctx.containerRoot}/${workName(key)}/track-`], STEP_LIMIT_MS).catch(() => {});
    const began = Date.now();
    try {
      // ffmpeg writes how far it is into a file of the work folder; read every few seconds and kept in the record (the
      // window's percent: taking the track out of a big film reads the whole film, tens of minutes).
      const progress = `progress-${e.runAt}.txt`;
      const tick = () => {
        const f = path.join(dir, progress);
        if (!fs.existsSync(f)) return;
        const size = fs.statSync(f).size;
        const fd = fs.openSync(f, 'r');
        const buf = Buffer.alloc(Math.min(size, 4096));
        try {
          fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        } finally {
          fs.closeSync(fd);
        }
        const out = progressOutMs(buf.toString('utf8'));
        if (out != null) write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extract' && x.outMs !== out ? { ...x, outMs: out } : undefined));
      };
      await watched(ctx.exec(extractArgs(video, e.track!, part, inside(key, progress)), EXTRACT_LIMIT_MS), () => ctx.exec(['pkill', '-KILL', '-f', part], STEP_LIMIT_MS), tick);
      await ctx.exec(['mv', '-f', part, inside(key, 'track.sup')], STEP_LIMIT_MS);
    } catch (err) {
      if (!same(key, e)) return true;
      if (err instanceof Stopped) return backToWaiting(key, e, err.why);
      return countFail(key, e, plainFailure(`taking the track 0:${e.track} out of the film (ffmpeg)`, err));
    }
    if (!same(key, e)) return true;
    let pictures: PgsPicture[];
    let broken: number | null;
    let times: number[];
    try {
      const r = readPgs(fs.readFileSync(path.join(dir, 'track.sup')));
      pictures = r.pictures;
      broken = r.brokenAt;
      times = r.times;
    } catch (err) {
      return countFail(key, e, `the track taken out could not be read: ${err}`);
    }
    // The self-check: the times read here against ffprobe's own list of the same file. Differing by more than half a
    // second, the reading stops and says so: a file out of step is worse than none. ffprobe not answering: said, and on.
    const said = await ctx.exec(checkArgs(inside(key, 'track.sup')), 60_000).catch((err) => {
      log(`${key}: the self-check could not be made (${plainFailure('ffprobe', err)}): the reading goes on`);
      return null;
    });
    if (!same(key, e)) return true;
    if (said != null) {
      const differs = selfCheck(times, said);
      if (differs) return fail(key, e, 'self_check', `the times read differ from ffprobe's: ${differs}`);
    }
    // The same times against the FILM's own track (not the copy): a copy shifted against the film shows here. A minute
    // around the first presentation and one around the middle; kept for the report. Not answered: said, and on.
    const windows = filmWindows(times);
    const film = await (async (): Promise<FilmEvidence | null> => {
      const starts = filmStarts(await ctx.exec(filmStartsArgs(video), 40_000), e.track!);
      const packets = await ctx.exec(filmPacketsArgs(video, e.track!, windows), 60_000);
      return { ...starts, ...filmCompare(times, packets, windows) };
    })().catch((err) => {
      log(`${key}: the check against the film's own track could not be made (${plainFailure('ffprobe', err)}): the reading goes on`);
      return null;
    });
    if (!same(key, e)) return true;
    if (film) {
      write(key, (x) => (x && x.askedAt === e.askedAt ? { ...x, film } : undefined));
      log(`${key}: against the film's own track: ${film.checked} presentations compared, median ${film.medianMs ?? '?'} ms, worst ${film.worstMs ?? '?'} ms, ${film.oursAlone} of ours and ${film.filmAlone} of the film's alone; the video starts at ${film.videoStart ?? '?'} ms, the track at ${film.subStart ?? '?'} ms`);
      const differs = filmVerdict(film);
      if (differs) return fail(key, e, 'self_check', `the times read differ from the film's own track: ${differs}`);
    }
    log(`${key}: the track 0:${e.track} was taken out in ${Math.round((Date.now() - began) / 1000)} s: ${pictures.length} pictures${broken != null ? ' (the file stopped short; what came before is kept)' : ''}`);
    if (pictures.length < MIN_PICTURES) {
      // A track of signs: the next English picture track, if there is one.
      clearWork(key, false);
      if (e.next?.length) return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extract' ? { ...x, phase: 'waiting', phaseAt: Date.now(), track: undefined } : undefined));
      return fail(key, e, 'no_pictures', `the track has ${pictures.length} pictures`);
    }
    try {
      // The lists of the reader's runs and the times: what the next phases need besides the track itself (its pictures
      // are written a run at a time, just before the run: a whole film's would be hundreds of megabytes).
      for (let b = 0; b * BATCH < pictures.length; b++) {
        const names = pictures.slice(b * BATCH, (b + 1) * BATCH).map((_p, i) => `/work/img/${String(b * BATCH + i + 1).padStart(5, '0')}.pgm`);
        fs.writeFileSync(path.join(dir, `batch-${String(b + 1).padStart(4, '0')}.list`), `${names.join('\n')}\n`);
      }
      fs.writeFileSync(path.join(dir, 'times.json'), JSON.stringify(pictures.map((p) => [p.start, p.end])));
      parsed = { dir, pictures };
    } catch (err) {
      return countFail(key, e, `the pictures could not be written: ${err}`);
    }
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extract' ? { ...x, phase: 'ocr', phaseAt: Date.now(), images: pictures.length, read: 0, fails: 0, held: undefined, heldAt: undefined } : undefined));
  };

  /** A step stopped for a viewing or a stop of subtitles: the reading waits again (nothing counted against it). */
  const backToWaiting = (key: string, e: OcrEntry, why: 'watching' | 'paused') => {
    log(`${key}: stopped in "${e.phase}" (${why === 'watching' ? 'somebody watches' : 'subtitles were stopped'}): it goes on afterwards`);
    clearWork(key, false);
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === e.phase ? { ...x, phase: 'waiting', phaseAt: Date.now(), next: [x.track!, ...(x.next ?? [])], track: undefined, held: why, heldAt: Date.now() } : undefined)) && false;
  };

  /** The pictures of the track last read (a run's pictures are written from it; read again from the file after a restart). */
  let parsed: { dir: string; pictures: PgsPicture[] } | null = null;
  const picturesOf = (dir: string): PgsPicture[] => {
    if (parsed?.dir === dir) return parsed.pictures;
    const pictures = readPgs(fs.readFileSync(path.join(dir, 'track.sup'))).pictures;
    parsed = { dir, pictures };
    return pictures;
  };
  /** Writes one run's pictures (and removes the run before's). */
  const writeRun = (dir: string, list: string) => {
    const img = path.join(dir, 'img');
    fs.rmSync(img, { recursive: true, force: true });
    fs.mkdirSync(img, { recursive: true });
    const all = picturesOf(dir);
    const b = Number(list.slice(6, 10)) - 1;
    all.slice(b * BATCH, (b + 1) * BATCH).forEach((p, i) => fs.writeFileSync(path.join(img, `${String(b * BATCH + i + 1).padStart(5, '0')}.pgm`), toPgm(p)));
  };

  /**
   * The reader, ready and proven in this run of CineHarbor: its image built once when it is not on the Mac (its recipe in
   * engines/subocr.ts), then its self-test (`selfTest`). A self-test that fails ends the reading at once, plainly, with
   * what the reader said (`reader_broken`): a reader that cannot start would fail every film the same way.
   */
  let readerProven = false;
  /** Whether the Hebrew model read its word back at the last self-test (an English reading never waits for it). */
  let hebrewProven = false;
  const ensureReader = async (key: string, e: OcrEntry): Promise<boolean> => {
    if (readerProven && (langOf(e) !== 'he' || hebrewProven)) return true;
    const built = await buildIfMissing();
    if (built) {
      const n = (e.pulls ?? 0) + 1;
      if (n >= MAX_FAILS) return fail(key, e, 'reader_unavailable', built) && false;
      write(key, (x) => (x && x.askedAt === e.askedAt ? { ...x, pulls: n } : undefined));
      log(`${key}: ${built}; tried again (${n} of ${MAX_FAILS})`);
      return false;
    }
    const t = await selfTest();
    if (!same(key, e)) return false;
    // A reader that ran and failed (an exit code, or "Hello" read wrong) fails every film the same way: the end at once.
    if (!t.ok && t.ran) return fail(key, e, 'reader_broken', t.words) && false;
    // The Hebrew model that ran and failed fails every Hebrew film alike: a Hebrew reading ends; English ones go on.
    if (t.ok && langOf(e) === 'he' && !t.he.ok && t.he.ran) return fail(key, e, 'reader_broken', t.he.words) && false;
    // One that did not answer in time, or did not run (a busy Mac, docker slow): counted like a build, tried again.
    if (!t.ok || (langOf(e) === 'he' && !t.he.ok)) {
      const words = t.ok ? t.he.words : t.words;
      const n = (e.pulls ?? 0) + 1;
      if (n >= MAX_FAILS) return fail(key, e, 'reader_unavailable', words) && false;
      write(key, (x) => (x && x.askedAt === e.askedAt ? { ...x, pulls: n } : undefined));
      log(`${key}: ${words}; tried again (${n} of ${MAX_FAILS})`);
      return false;
    }
    return (readerProven = true);
  };
  /** The reader's image built when it is not on the Mac: null when it is there, else Core's words for the failure. */
  const buildIfMissing = async (): Promise<string | null> => {
    const have = await ctx.docker(['image', 'inspect', '--format', '{{.Id}}', READER_IMAGE], STEP_LIMIT_MS).then(
      () => true,
      () => false,
    );
    if (have) return null;
    log(`the reader's image is built (${READER_IMAGE}: Alpine 3.20's Tesseract 5.3.4 and its English and Hebrew models, about 45 MB)`);
    try {
      const dir = path.join(ctx.root, '.reader');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'Dockerfile'), READER_DOCKERFILE);
      await ctx.docker(['build', '--pull=false', '-t', READER_IMAGE, dir], BUILD_LIMIT_MS);
      return null;
    } catch (err) {
      return plainFailure('building the reader', err);
    }
  };
  /** The self-test asked by hand: the image built if needed, then tested. */
  const checkReader = async () => {
    const built = await buildIfMissing();
    if (built) return { ok: false, words: built, ran: false, he: { ok: false, words: built, ran: false } };
    const t = await selfTest();
    readerProven = t.ok;
    return t;
  };
  /**
   * The reader's self-test: its version, then a generated picture of "Hello" read back. Kept in `subtitles.ocrReader`
   * (the report says it). Also asked by hand (`POST /api/subtitles/ocr/selftest`).
   */
  type Test = { ok: boolean; words: string; ran: boolean };
  const selfTest = async (): Promise<Test & { version?: string; he: Test }> => {
    const dir = path.join(ctx.root, '.reader');
    let out: Test & { version?: string };
    let he: Test = { ok: false, words: 'the Hebrew model was not tried (the reader failed before it)', ran: false };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'hello.pgm'), helloPgm());
      fs.writeFileSync(path.join(dir, 'shalom.pgm'), shalomPgm());
      const args = selfTestArgs(dir);
      await ctx.docker(['rm', '-f', `${OCR_CONTAINER}-test`], STEP_LIMIT_MS).catch(() => {});
      let version = '';
      try {
        version = (await ctx.docker(args.version, SELF_TEST_LIMIT_MS)).split('\n')[0].trim().slice(0, 60);
      } catch (err) {
        throw new Error(plainFailure('the reader\'s self-test (its version)', err));
      }
      let read = '';
      try {
        read = (await ctx.docker(args.hello, SELF_TEST_LIMIT_MS)).trim();
      } catch (err) {
        throw new Error(plainFailure('the reader\'s self-test (reading "Hello")', err));
      }
      out = /hello/i.test(read) ? { ok: true, words: `${version}; read "${read.slice(0, 40)}"`, version, ran: true } : { ok: false, words: `the reader's self-test: "Hello" was read as "${read.slice(0, 40)}"`, version, ran: true };
      // The Hebrew model (K20): its own word read back. Failing, only Hebrew readings end; English ones go on.
      if (out.ok) {
        try {
          const heRead = (await ctx.docker(args.hebrew, SELF_TEST_LIMIT_MS)).trim();
          he = heRead.includes('שלום') ? { ok: true, words: `read "${heRead.slice(0, 40)}"`, ran: true } : { ok: false, words: `the reader's self-test: the Hebrew word was read as "${heRead.slice(0, 40)}"`, ran: true };
        } catch (err) {
          const words = plainFailure('the reader\'s self-test (reading Hebrew)', err);
          he = { ok: false, words, ran: /: exit code \d+/.test(words) };
        }
        out = { ...out, words: `${out.words}; Hebrew ${he.ok ? he.words : `failed: ${he.words}`}` };
      }
    } catch (err) {
      const words = err instanceof Error ? err.message : String(err);
      // Ran: the reader answered with an exit code. A limit passed, or no code at all, says nothing about the reader.
      out = { ok: false, words, ran: /: exit code \d+/.test(words) };
    }
    try {
      store.set(READER_KEY, { at: Date.now(), image: READER_IMAGE, ok: out.ok, hebrew: he.ok, words: out.words.slice(0, 500) });
    } catch {
      // Only the report's line.
    }
    log(`the reader's self-test ${out.ok ? 'passed' : 'failed'}: ${out.words}`);
    if (!out.ok) readerProven = false;
    hebrewProven = out.ok && he.ok;
    return { ...out, he };
  };

  /** OCR: one run of the reader over the next list not read yet; its table is kept in the work folder. */
  const readNext = async (key: string, e: OcrEntry): Promise<boolean> => {
    const dir = work(key);
    let lists: string[];
    try {
      lists = fs.readdirSync(dir).filter((f) => /^batch-\d{4}\.list$/.test(f)).sort();
    } catch {
      lists = [];
    }
    // The work folder is gone (removed by hand, or the Mac's disk cleaned): the track is taken out again.
    if (!lists.length) return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'ocr' ? { ...x, phase: 'waiting', phaseAt: Date.now(), next: [x.track!, ...(x.next ?? [])], track: undefined } : undefined));
    // A table kept by a reader of before (one long answer, no picture names) is read again, by name.
    for (const l of lists) {
      const t = path.join(dir, l.replace(/\.list$/, '.tsv'));
      try {
        if (fs.existsSync(t) && !fs.readFileSync(t, 'utf8').startsWith('##CINEHARBOR-PAGE ')) fs.rmSync(t, { force: true });
      } catch {
        // Read again below, or the clean-up finds it missing.
      }
    }
    const todo = lists.find((l) => !fs.existsSync(path.join(dir, l.replace(/\.list$/, '.tsv'))));
    if (!todo) return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'ocr' ? { ...x, phase: 'clean', phaseAt: Date.now() } : undefined));
    if ((e.ranMs ?? 0) > FILM_LIMIT_MS) return fail(key, e, 'too_long', `the reader worked ${Math.round((e.ranMs ?? 0) / 60_000)} minutes on this film`);
    if (!(await ensureReader(key, e))) return false;
    if (!same(key, e)) return true;
    // The fetch can take minutes: a viewing or a stop of subtitles that began meanwhile is honoured before the run.
    if (ctx.paused()) return hold(key, e, 'paused') && false;
    if (ctx.watching() !== false) return hold(key, e, 'watching') && false;
    // A container of an earlier run (cut by a restart) is removed first: one reader at a time.
    await ctx.docker(['rm', '-f', OCR_CONTAINER], STEP_LIMIT_MS).catch(() => {});
    if (!same(key, e)) return true;
    try {
      writeRun(dir, todo);
    } catch (err) {
      // The track is gone from the work folder (removed by hand, the Mac's disk cleaned): it is taken out again.
      log(`${key}: the pictures of the run could not be written (${err}): the track is taken out again`);
      return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'ocr' ? { ...x, phase: 'waiting', phaseAt: Date.now(), next: [x.track!, ...(x.next ?? [])], track: undefined } : undefined));
    }
    const began = Date.now();
    let tsv: string;
    try {
      tsv = await watched(ctx.docker(readerArgs(dir, todo, langOf(e)), BATCH_LIMIT_MS), () => ctx.docker(['rm', '-f', OCR_CONTAINER], STEP_LIMIT_MS));
    } catch (err) {
      if (!same(key, e)) return true;
      // A viewing begun, or subtitles stopped: the run is dropped, and taken again afterwards (the runs before are kept).
      if (err instanceof Stopped) {
        log(`${key}: the reading stopped for ${err.why === 'watching' ? 'a viewing' : 'a stop of subtitles'}: it goes on afterwards`);
        return hold(key, e, err.why) && false;
      }
      write(key, (x) => (x && x.askedAt === e.askedAt ? { ...x, ranMs: (x.ranMs ?? 0) + (Date.now() - began) } : undefined));
      return countFail(key, { ...e, ranMs: (e.ranMs ?? 0) + (Date.now() - began) }, plainFailure(`the reader's run ${todo.slice(6, 10)}`, err));
    }
    if (!same(key, e)) return true;
    const n = Math.min(BATCH, (e.images ?? 0) - (Number(todo.slice(6, 10)) - 1) * BATCH);
    // Every picture of the run has its own answer, under its own name: one missing (a cut answer) and the run is a failure.
    try {
      const names = fs.readFileSync(path.join(dir, todo), 'utf8').split('\n').filter(Boolean).map((f) => f.replace(/^.*\//, ''));
      const { ended } = readPages(tsv);
      const missing = names.filter((x) => !ended.has(x));
      if (missing.length) return countFail(key, e, `the reader's answer misses ${missing.length} of ${names.length} pictures (the first: ${missing[0]})`);
      const bad = names.find((x) => ended.get(x) !== 0);
      if (bad) return countFail(key, e, `the reader failed on picture ${bad} (exit code ${ended.get(bad)})`);
    } catch (err) {
      return countFail(key, e, `the reader's answer could not be checked: ${err}`);
    }
    try {
      // Written whole, then named: a table cut by a restart is never taken for a run that ended.
      const t = path.join(dir, `${todo.replace(/\.list$/, '.tsv')}.part`);
      fs.writeFileSync(t, tsv);
      fs.renameSync(t, t.replace(/\.part$/, ''));
    } catch (err) {
      return countFail(key, e, `the reader's answer could not be kept: ${err}`);
    }
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'ocr' ? { ...x, read: Math.min(x.images ?? 0, (x.read ?? 0) + n), ranMs: (x.ranMs ?? 0) + (Date.now() - began), fails: 0, held: undefined, heldAt: undefined } : undefined));
  };

  /** Clean: the text of every picture cleaned, the English file made, and written beside the film (never over another). */
  const clean = async (key: string, e: OcrEntry): Promise<boolean> => {
    const dir = work(key);
    let srt: string;
    let counts: OcrCounts;
    try {
      const times = JSON.parse(fs.readFileSync(path.join(dir, 'times.json'), 'utf8')) as [number, number][];
      const c = noCounts();
      // Hebrew is never put through the English word rules (K20).
      const cleanOf = langOf(e) === 'he' ? cleanHebrewCue : cleanCue;
      let empty = 0;
      const cues: { start: number; end: number; lines: string[] }[] = [];
      const tables = fs.readdirSync(dir).filter((f) => /^batch-\d{4}\.tsv$/.test(f)).sort();
      for (const t of tables) {
        const b = Number(t.slice(6, 10)) - 1;
        // Each picture's text by its own file name (never by its place in the answer).
        const { pages } = readPages(fs.readFileSync(path.join(dir, t), 'utf8'));
        for (let i = 0; i < BATCH && b * BATCH + i < times.length; i++) {
          const raw = pages.get(`${String(b * BATCH + i + 1).padStart(5, '0')}.pgm`) ?? [];
          const lines = cleanOf(raw, c);
          if (!lines.length) empty++;
          const [start, end] = times[b * BATCH + i];
          cues.push({ start, end, lines });
        }
      }
      // A Hebrew file carries the owner's direction marks, as every Hebrew file of the library (9.22).
      srt = langOf(e) === 'he' ? markText(srtOf(cues), ctx.marks?.() ?? 'wrap') : srtOf(cues);
      const kept = cues.filter((x) => x.lines.length);
      counts = { images: times.length, empty, lines: kept.reduce((n, x) => n + x.lines.length, 0), cues: kept.length, words: c.words, fixed: c.fixed, unknown: c.unknown, dropped: c.dropped };
      if (!kept.length) return fail(key, e, 'nothing_read', `${times.length} pictures, no text read in any`);
      fs.writeFileSync(path.join(dir, 'out.srt'), srt);
    } catch (err) {
      // The work folder lost its parts: the track is taken out again.
      log(`${key}: the read text could not be put together (${err}): the track is taken out again`);
      return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'clean' ? { ...x, phase: 'waiting', phaseAt: Date.now(), next: [x.track!, ...(x.next ?? [])], track: undefined } : undefined));
    }
    const item = await ctx.readItem(e.kind, e.id);
    if (!same(key, e)) return true;
    if (!item?.path) return hold(key, e, 'engine') && false;
    if (ctx.folderThere(item.path.replace(/\/[^/]*$/, '')) !== true) return hold(key, e, 'disk') && false;
    const target = sideFileFor(item.path, langOf(e));
    try {
      // The same file there already is this reading's own (a run cut after it wrote it); any other file of that name is
      // somebody's and is never written over (exit 3).
      // A file there that is the one a reading of ours wrote (its hash, $3) is replaced; any other is never written over.
      await ctx.exec(
        [
          'sh', '-c',
          'cmp -s "$1" "$2" && exit 0; if [ -e "$2" ]; then [ -n "$3" ] || exit 3; [ "$(sha1sum < "$2" | cut -d" " -f1)" = "$3" ] || exit 3; cp "$1" "$2.cineharbor-part" && mv -f "$2.cineharbor-part" "$2"; exit $?; fi; cp "$1" "$2.cineharbor-part" && mv -n "$2.cineharbor-part" "$2"; if [ -e "$2.cineharbor-part" ]; then rm -f "$2.cineharbor-part"; exit 3; fi; exit 0',
          'sh', inside(key, 'out.srt'), target, ctx.ownHash?.(target) ?? '',
        ],
        STEP_LIMIT_MS,
      );
    } catch (err) {
      if (!same(key, e)) return true;
      // A file of that name is somebody's: never written over. What was read is kept (to download) and the reading
      // ends as read, not written beside the film; nothing is translated from it (it is not beside the film).
      if (/\(3\)/.test(String(err))) {
        log(`${key}: read (${counts.lines} lines), but a file of the ${LANG_WORD[langOf(e)]} subtitle's name is beside the film already: not written there; the read file is kept`);
        clearWork(key, true);
        return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'clean' ? { ...x, phase: 'ready', phaseAt: Date.now(), counts, read: x.images, notBeside: true, held: undefined, heldAt: undefined } : undefined));
      }
      return countFail(key, e, plainFailure(`writing the ${LANG_WORD[langOf(e)]} file beside the film`, err));
    }
    if (!same(key, e)) return true;
    try {
      ctx.wroteBeside?.(target, Buffer.byteLength(srt), crypto.createHash('sha1').update(srt).digest('hex'));
    } catch {
      // Only the re-time's rule: the file is written all the same.
    }
    if (langOf(e) === 'he') {
      try {
        ctx.madeHebrew?.(e, item.path.replace(/\/[^/]*$/, ''));
      } catch {
        // Only the engine's list and Plex's look: the file is there all the same.
      }
    }
    log(`${key}: read: ${counts.images} pictures, ${counts.cues} subtitles, ${counts.lines} lines; ${counts.words} words, ${counts.fixed} mended, ${counts.unknown} in no list, ${counts.dropped} notes left out, ${counts.empty} pictures with no text`);
    clearWork(key, true);
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'clean' ? { ...x, phase: 'ready', phaseAt: Date.now(), counts, read: x.images, version: OCR_VERSION, held: undefined, heldAt: undefined } : undefined));
  };

  /** Ready: the translation is asked (routes/subtitles.ts), then the reading has ended. */
  const hand = async (key: string, e: OcrEntry): Promise<boolean> => {
    // A Hebrew reading made the Hebrew file itself: nothing to translate (K20).
    const got = langOf(e) === 'he' ? (e.notBeside ? 'file_there' : 'hebrew_read') : await ctx.handOver(e).catch((err) => {
      app.log.warn(`Subtitles reading: the hand-over of ${key} failed: ${err}`);
      return null;
    });
    if (!got) return false;
    if (got === 'not_now') return hold(key, e, 'paused') && false;
    if (!same(key, e)) return true;
    const at = Date.now();
    log(`${key}: handed to the translation (${got})`);
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'ready' ? { ...x, phase: 'handed', phaseAt: at, endedAt: at, handed: got, held: undefined, heldAt: undefined } : undefined));
  };

  /** One step of the oldest reading not ended. True when something moved (the next step may move more). */
  const step = async (): Promise<boolean> => {
    const now = Date.now();
    for (const [key, e] of live()) {
      if ((e.cuts ?? 0) > MAX_CUTS) return fail(key, e, 'cut_too_often', `cut ${e.cuts} times by a restart of CineHarbor`);
      if ((e.phase === 'waiting' || e.held) && now - e.phaseAt > WAIT_LIMIT_MS) return fail(key, e, 'waited_too_long', `it waited (${e.held ?? 'its turn'}) for twelve hours`);
    }
    const list = live();
    if (!list.length) return false;
    const [key, e] = list[0];
    // The others wait their turn (one reading at a time: the film's disk and the Mac's processors).
    for (const [k, x] of list.slice(1)) if (x.held !== 'turn') hold(k, x, 'turn');
    if (e.phase === 'ready') return hand(key, e);
    // Nothing heavy while subtitles are stopped on purpose, or while somebody watches (or it cannot be told).
    if (ctx.paused()) return hold(key, e, 'paused') && false;
    if (ctx.watching() !== false) return hold(key, e, 'watching') && false;
    // The holds decided here end here; one of the disk or the engine ends when its phase moves on (its since is kept).
    if (e.held === 'paused' || e.held === 'watching' || e.held === 'turn') free(key, e);
    const cur = entryOf(key);
    if (!cur || cur.askedAt !== e.askedAt) return true;
    switch (cur.phase) {
      case 'waiting':
        return begin(key, cur);
      case 'extract':
        return extract(key, cur);
      case 'ocr':
        return readNext(key, cur);
      case 'clean':
        return clean(key, cur);
      default:
        return false;
    }
  };

  /** One run at a time (rule 4): a call while one runs makes one more run after it. */
  let running: Promise<void> | null = null;
  let again = false;
  const kick = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    const run = (async () => {
      do {
        again = false;
        for (let i = 0; i < 40 && (await step()); i++);
      } while (again);
    })()
      .catch((err) => app.log.warn(`Subtitles reading: a step failed: ${err}`))
      .finally(() => {
        running = null;
        try {
          arm();
        } catch {
          // The record could not be read: the next request or look tries again.
        }
        if (again) void kick();
      });
    running = run;
    return run;
  };
  /** Every 30 s while a reading has not ended; nothing ticks otherwise. */
  let timer: ReturnType<typeof setInterval> | null = null;
  const arm = () => {
    const waits = live().length > 0;
    if (waits && !timer) {
      timer = setInterval(() => void kick(), 30_000);
      timer.unref?.();
    } else if (!waits && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
    timer = null;
  });
  // Old readings' work folders go with their entries (a week after they ended).
  try {
    const keep = new Set(Object.keys(entries()).map(workName));
    if (fs.existsSync(ctx.root)) for (const f of fs.readdirSync(ctx.root)) if (!keep.has(f) && !f.startsWith('.')) fs.rmSync(path.join(ctx.root, f), { recursive: true, force: true });
  } catch {
    // Best effort: the next start tries again.
  }

  const view = (kind: Kind, id: number): OcrView => {
    const e = entryOf(`${kind}:${id}`);
    if (!e) return { state: 'none', percent: null, held: null, reason: null, words: null, handed: null, lines: null, file: false, askedAt: null, step: null, stepPercent: null, since: null, etaMs: null, heldSince: null };
    const now = Date.now();
    /** What is left, from what was done in the time it took (null until there is enough to tell). */
    const eta = (done: number, of: number, tookMs: number) => (done > 0 && of > 0 && done / of >= 0.02 ? Math.max(0, Math.round((tookMs * (of - done)) / done)) : null);
    const turn = !ocrEnded(e) && live()[0]?.[0] !== `${kind}:${id}`;
    let step: OcrView['step'] = null;
    let stepPercent: number | null = null;
    let etaMs: number | null = null;
    if (e.phase === 'waiting') step = 'wait';
    else if (e.phase === 'extract') {
      step = 'extract';
      if (e.durationMs && e.outMs != null) {
        stepPercent = Math.min(99, Math.floor((100 * e.outMs) / e.durationMs));
        etaMs = eta(e.outMs, e.durationMs, now - e.phaseAt);
      }
    } else if (e.phase === 'ocr') {
      step = 'read';
      stepPercent = e.images ? Math.floor((100 * (e.read ?? 0)) / e.images) : 0;
      etaMs = eta(e.read ?? 0, e.images ?? 0, e.ranMs ?? 0);
    } else if (e.phase === 'clean' || e.phase === 'ready') {
      step = 'clean';
      stepPercent = e.phase === 'ready' ? 100 : 50;
    }
    const percent =
      e.phase === 'waiting' ? 0 : e.phase === 'extract' ? 2 : e.phase === 'ocr' ? 5 + Math.floor((90 * (e.read ?? 0)) / Math.max(1, e.images ?? 1)) : e.phase === 'clean' ? 96 : e.phase === 'failed' ? null : 100;
    return {
      state: e.phase,
      percent,
      // Another reading asked before it and not ended: it waits its turn, whatever the record says yet.
      held: ocrEnded(e) ? null : turn ? 'turn' : (e.held ?? null),
      reason: e.reason ?? null,
      words: e.words ?? null,
      handed: e.handed ?? null,
      lines: e.counts?.lines ?? null,
      file: fileOf(kind, id) != null,
      askedAt: e.askedAt,
      step,
      stepPercent,
      since: ocrEnded(e) ? null : e.phaseAt,
      etaMs,
      heldSince: ocrEnded(e) ? null : turn ? e.phaseAt : e.held ? (e.heldAt ?? null) : null,
      tracks: e.tracks ?? [],
      track: e.track ?? null,
      // Read and written by a reader of before this one (it could read a film's subtitles out of step): offered again.
      older: e.phase === 'handed' && (e.version ?? 1) < OCR_VERSION,
      ...(e.lang === 'he' ? { lang: 'he' as const } : {}),
    };
  };
  /** The English file this reading made, kept in CineHarbor's folder; null when there is none. */
  const fileOf = (kind: Kind, id: number): string | null => {
    const e = entryOf(`${kind}:${id}`);
    if (!e || !(e.phase === 'ready' || e.phase === 'handed')) return null;
    const f = path.join(work(`${kind}:${id}`), 'out.srt');
    return fs.existsSync(f) ? f : null;
  };

  /**
   * "Stop reading" (the owner's tap): the end is written first (rule 1: a step under way sees it and acts on nothing
   * more), then the tool at work is ended (ffmpeg in the subtitle engine's container, or the reader's container) and the
   * work folder emptied. False when there is nothing to stop.
   */
  const stop = async (key: string): Promise<boolean> => {
    const e = entryOf(key);
    if (!e || ocrEnded(e)) return false;
    const at = Date.now();
    if (!write(key, (x) => (x && x.askedAt === e.askedAt && !ocrEnded(x) ? { ...x, phase: 'failed', phaseAt: at, endedAt: at, reason: 'stopped', words: undefined, held: undefined, heldAt: undefined } : undefined))) return false;
    log(`${key} stopped by the owner in its phase "${e.phase}"`);
    // Only this reading's own tools: its own part file's run, and the one reader container when this reading is at work.
    if (e.phase === 'extract') await ctx.exec(['pkill', '-KILL', '-f', `${ctx.containerRoot}/${workName(key)}/track-`], STEP_LIMIT_MS).catch(() => {});
    if (e.phase === 'ocr') await ctx.docker(['rm', '-f', OCR_CONTAINER], STEP_LIMIT_MS).catch(() => {});
    clearWork(key, false);
    ctx.onFail?.();
    arm();
    return true;
  };

  // The readings from before a restart go on.
  arm();
  void kick();

  return { ask, stop, checkReader, view, fileOf, entries, entryOf, kick, idle: async () => { while (running) await running; } };
}

export type OcrMachine = ReturnType<typeof ocrMachine>;
