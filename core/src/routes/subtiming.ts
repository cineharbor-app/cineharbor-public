import type { FastifyInstance, FastifyReply } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import type { BesideFile } from '../engines/subbeside.ts';
import { SAME_UNDER_MS, changeTiming, fileKey, histTime, isSrt, logTiming, parseRetime, readTiming, type HistNote, type TimingAct, type TimingEnd, type TimingEntry } from '../engines/subtiming.ts';

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Kind = 'movie' | 'episode';
type Job = { job_id: number; job_name: string; status: string; progress_value?: number; progress_max?: number };
/** `beside`: a file beside the video that the engine does not list (Core found it in the folder itself). */
type Sub = { code2: string; path: string | null; forced?: boolean; hi?: boolean; file_size?: number; beside?: true };
/** A history entry as the engine sends it (api/movies/history.py, api/episodes/history.py: no entry number). */
type Hist = { action?: number; description?: string; subtitles_path?: string | null; parsed_timestamp?: string | null };

/** The parts of the translations' routes the timing needs (routes/subtitles.ts fills them in). */
export interface TimingCtx {
  app: FastifyInstance;
  stack: Pick<StackManager, 'bazarr'>;
  store: Store;
  /** Subtitles stopped on purpose: the code, or null. */
  paused: () => string | null;
  /** Somebody watches (Viewing mode); null when it cannot be told (then a re-time is not asked: it reads the whole video). */
  watching: () => boolean | null;
  /** A translation of this title asked from here and not ended. */
  translating: (kind: Kind, id: number) => boolean;
  /**
   * A download through CineHarbor for this title in this language has not answered yet (one with no language, from a
   * page of before, counts for every language): the job's end would put the old file, re-timed, over the new one.
   */
  downloading?: (kind: Kind, id: number, lang: string) => boolean;
  scanFolder?: (kind: 'movie' | 'tv', containerFolder: string, writerDone?: boolean) => Promise<void>;
  /**
   * The Hebrew and English `.srt` files beside a video (its path as the engines see it), read from the folder itself
   * (engines/subbeside.ts): the engine lists only names it can match to the video, so "Film.Hebrew.srt", which a phone's
   * copy does take, would have no timing. Null: the folder could not be read (that tells nothing, rule 6).
   */
  beside?: (video: string) => Promise<BesideFile[] | null>;
  /** Called when a re-time owed after a translation ended (its end, for the translation's record). */
  onAutoEnd?: (key: string, end: TimingEnd) => void;
}

/** A step's request to the engine is cut after this long. */
export const STEP_LIMIT_MS = 60_000;
/**
 * A read of the title's list (before an act, and its size after a step) is cut after this long, one try: a step's
 * whole request then ends within 85 s (10 + 60 + 10 and Core's own work), before a tunnel from away cuts it at 100 s.
 */
export const LIST_LIMIT_MS = 10_000;
/** A re-time not seen ended this long after it was asked (time it could not run not counted) ends as "not known". */
export const RETIME_LIMIT_MS = 30 * 60_000;
/** A re-time's job seen before and missing this long from lists that were read was lost by the engine. */
const LOST_AFTER_MS = 20_000;
/**
 * A file beside the video that the engine does not list is seen by a look at the folder as it is this moment, not by a
 * list the engine writes when its work is done: a look can fall between the engine's two steps (the old file removed and
 * the new one not yet named; the new file there and its history entry not yet written). So what such a look seems to
 * say (gone, replaced) is concluded only when a look this much later says it too.
 */
export const DOUBT_MS = 3_000;
/** A re-time asked and never seen in a list: looked at again (the history, then asked once more) only this long after. */
const UNSEEN_AFTER_MS = 60_000;
/** The farthest a total may be asked to stand from the start (a tap never asks for more; anything else is refused). */
const MAX_TOTAL_MS = 10 * 60_000;

const queryOf = (kind: Kind, id: number) => (kind === 'movie' ? `/movies?radarrid[]=${id}` : `/episodes?episodeid[]=${id}`);
// The title's whole history (no length: the engine then sends all of it, newest first): its re-times of a file are counted.
const histOf = (kind: Kind, id: number) => (kind === 'movie' ? `/movies/history?radarrid=${id}` : `/episodes/history?episodeid=${id}`);
const baseName = (p: string | null | undefined) => (p ?? '').replace(/^.*[\\/]/, '');
const active = (j: Job) => j.status === 'pending' || j.status === 'running';
/** The engine's job of a re-time of this file: "Syncing <path>" while it waits or runs, "Synced <path>" once it ended. */
const isRetimeOf = (j: Job, path: string) => j.job_name === `Syncing ${path}` || j.job_name === `Synced ${path}`;
/** This file's re-times in the title's history (newest first, as the engine orders them by time). */
const retimesOf = (hist: Hist[], path: string) => hist.filter((h) => h.action === 5 && baseName(h.subtitles_path) === baseName(path));
const noteOf = (hist: Hist[], path: string): HistNote => {
  const mine = retimesOf(hist, path);
  return { n: mine.length, at: mine[0]?.parsed_timestamp ?? null, text: mine[0]?.description ?? null };
};
/**
 * The newest re-time entry of this file, when it is new since the note taken before the ask: their count grew, or its
 * time is later than the newest one noted (the engine's own clean-up may take an old entry away as a new one comes).
 * Null: no new entry.
 */
const newEntry = (hist: Hist[], path: string, before: HistNote | undefined): Hist | null => {
  const mine = retimesOf(hist, path);
  if (!mine.length || !before) return null;
  if (mine.length > before.n) return mine[0];
  // A time that cannot be read tells nothing: only the count then says a new one.
  const now = histTime(mine[0].parsed_timestamp);
  const was = histTime(before.at);
  return now != null && was != null && now > was ? mine[0] : null;
};

export function timingMachine(ctx: TimingCtx) {
  const { app, store } = ctx;
  const bootAt = Date.now();
  /** A count that begins again always gets a new mark, even within the same millisecond (a tap names the count it was made from). */
  const nextOrigin = (was?: number) => Math.max(Date.now(), (was ?? 0) + 1);
  const entries = () => readTiming(store);
  const entryOf = (key: string) => entries()[key] ?? null;
  /** A background write: one that fails is said in the log and is false (an intent not saved is not acted on). */
  const write = (key: string, change: (e: TimingEntry | null) => TimingEntry | null | undefined) => {
    try {
      changeTiming(store, key, change);
      return true;
    } catch (err) {
      app.log.warn(`Subtitles timing: the record of ${key} could not be written: ${err}`);
      return false;
    }
  };
  const logLine = (how: 'step' | 'retime', by: 'hand' | 'auto', ms: number | null, end: TimingEnd['what']) => {
    try {
      logTiming(store, { at: Date.now(), how, by, ms, end });
    } catch {
      // Only the report's list: the move itself is recorded.
    }
  };

  // A step out when CineHarbor stopped: whether the engine applied it is not known (the request died with the old Core).
  // The total is then not known; the next size listed is taken as the file's (it may be the moved one).
  for (const [key, e] of Object.entries(entries()))
    if (e.act?.kind === 'step') write(key, (x) => (x?.act?.kind === 'step' ? { ...x, act: undefined, known: false, why: 'restart', total: 0, origin: nextOrigin(x.origin), adopt: true, also: undefined, last: { what: 'unknown', at: Date.now(), by: x.act.by } } : undefined));

  /** The listed size is this record's file: the size it holds, or one CineHarbor's own tidy wrote since. */
  const sameFile = (e: TimingEntry, size: number) => e.size === size || (e.also ?? []).includes(size);
  const fresh = (kind: Kind, id: number, sub: Sub, size: number | null, was?: TimingEntry | null): TimingEntry => ({ kind, id, lang: sub.code2, total: 0, known: true, origin: nextOrigin(was?.origin), size, ...(sub.beside ? { beside: true as const } : {}) });
  /**
   * The size rule, for a file as the engine lists it now: no record, a new one; a record of another size (nothing out),
   * another file (a new download, a new translation): it starts anew. After a cut move the size listed is taken as it is.
   * A size CineHarbor itself wrote (the tidy of a Hebrew file's direction marks) is the same file, not another one.
   */
  const settle = (kind: Kind, id: number, sub: Sub): TimingEntry | null => {
    const key = fileKey(sub.path!);
    const size = typeof sub.file_size === 'number' ? sub.file_size : null;
    let out: TimingEntry | null = null;
    write(key, (e0) => {
      if (!e0 || e0.kind !== kind || e0.id !== id) return (out = fresh(kind, id, sub, size));
      // Listed by the engine or not, as this read says (a file the engine began to list is its own from now on, and
      // one it no longer lists is not): the record follows the list.
      const moved = !!e0.beside !== !!sub.beside;
      const e: TimingEntry = moved ? { ...e0, beside: sub.beside ? true : undefined } : e0;
      const asIs = () => ((out = e), moved ? e : undefined);
      if (e.act || size == null) return asIs();
      if (e.adopt || e.size == null) return (out = { ...e, size, adopt: undefined });
      if (e.size === size) return asIs();
      // A size CineHarbor's own tidy wrote since (`rewritten`): the same file. It is the listed one from now on, and
      // the sizes written before it are no longer this file's.
      const at = (e.also ?? []).indexOf(size);
      if (at < 0) return (out = fresh(kind, id, sub, size, e));
      const later = e.also!.slice(at + 1);
      return (out = { ...e, size, also: later.length ? later : undefined });
    });
    return out ?? entryOf(key);
  };

  /**
   * The item as the engine lists it; null when it did not answer (that tells nothing). With it, the Hebrew and English
   * `.srt` files beside the video that the engine does not list (`beside`). The folder is read only when it is needed
   * (`folder`): `all` for the list the window shows and for a re-time of a file the engine does not list; a path when
   * only that file is looked for, and then only when the engine does not list it (an act on a listed file takes no
   * longer than before); `none` otherwise. `folderRead` false: the folder could not be read, so a file not found
   * here may still be there. Paths are compared in one form of their letters (the Mac's disk and the engine may
   * write "é" differently), so a file the engine lists is never shown a second time.
   */
  const samePath = (a: string | null | undefined, b: string) => !!a && a.normalize('NFC') === b.normalize('NFC');
  const readSubs = async (kind: Kind, id: number, limit: number | undefined, folder: 'all' | 'none' | (string & {})) => {
    const r = await ctx.stack.bazarr().get<{ data: { path?: string; subtitles?: Sub[] }[] }>(queryOf(kind, id), limit).catch(() => null);
    if (!r) return null;
    const video = r.data[0]?.path;
    const subs = [...(r.data[0]?.subtitles ?? [])];
    let folderRead = true;
    if (ctx.beside && video && folder !== 'none' && (folder === 'all' || !subs.some((s) => s.path === folder))) {
      const found = await ctx.beside(video).catch(() => null);
      const dir = video.replace(/\/[^/]*$/, '');
      if (!found) folderRead = false;
      else for (const f of found) if (!subs.some((s) => samePath(s.path, `${dir}/${f.name}`))) subs.push({ code2: f.lang, path: `${dir}/${f.name}`, forced: false, hi: false, file_size: f.size, beside: true });
    }
    return { path: video, subs, folderRead };
  };
  const allJobs = async (limit?: number) => (await ctx.stack.bazarr().get<{ data: Job[] }>('/system/jobs', limit).catch(() => null))?.data ?? null;
  const readHistory = async (kind: Kind, id: number, limit?: number) => (await ctx.stack.bazarr().get<{ data: Hist[] }>(histOf(kind, id), limit).catch(() => null))?.data ?? null;
  const scan = (kind: Kind, path: string) => {
    if (ctx.scanFolder) void ctx.scanFolder(kind === 'movie' ? 'movie' : 'tv', path.replace(/\/[^/]*$/, '')).catch(() => {});
  };
  const params = (e: TimingEntry, sub: Sub, path: string) => ({ language: sub.code2, path, type: e.kind, id: e.id, forced: sub.forced ? 'True' : 'False', hi: sub.hi ? 'True' : 'False' });

  /** What the window is told of one file. */
  const viewOf = (e: TimingEntry | null) => ({
    total: e?.total ?? 0,
    known: e?.known ?? true,
    why: e?.why ?? null,
    origin: e?.origin ?? null,
    act: e?.act ? e.act.kind : null,
    progress: e?.act?.kind === 'retime' ? (e.act.progress ?? null) : null,
    by: e?.act?.by ?? e?.last?.by ?? null,
    last: e?.last ? { what: e.last.what, ms: e.last.ms ?? null, at: e.last.at } : null,
  });

  /** The size after an act (one read, at most 10 s); null when it cannot be told (then the next size listed is taken). */
  const sizeAfter = async (kind: Kind, id: number, path: string) => {
    const r = await readSubs(kind, id, LIST_LIMIT_MS, path);
    const s = r?.subs.find((x) => x.path === path);
    return s && typeof s.file_size === 'number' ? s.file_size : null;
  };

  /** The checks every act shares. A code to refuse with, or the file and its record. */
  const look = async (kind: Kind, id: number, path: unknown): Promise<{ code: string; status: number; words?: string } | { sub: Sub; e: TimingEntry; video?: string }> => {
    if (typeof path !== 'string' || !path) return { code: 'gone', status: 404 };
    if (!isSrt(path)) return { code: 'not_srt', status: 409 };
    if (ctx.translating(kind, id)) return { code: 'translating', status: 409 };
    const r = await readSubs(kind, id, LIST_LIMIT_MS, path);
    if (!r) return { code: 'refused', status: 502, words: 'the subtitle engine did not answer' };
    const sub = r.subs.find((s) => s.path === path);
    // Not listed by the engine, and the folder could not be read: it may be there all the same (rule 6).
    if (!sub && !r.folderRead) return { code: 'no_folder', status: 503, words: 'the folder of the video could not be read' };
    if (!sub) return { code: 'gone', status: 404 };
    // Read again after the wait (rule 3).
    if (ctx.paused()) return { code: ctx.paused()!, status: 503 };
    if (ctx.translating(kind, id)) return { code: 'translating', status: 409 };
    const e = settle(kind, id, sub);
    if (!e) return { code: 'refused', status: 500, words: 'the record could not be written' };
    return { sub, e, video: r.path };
  };

  const refuse = (reply: FastifyReply, code: string, status: number, words?: string, e?: TimingEntry | null) => reply.code(status).send({ error: code, words: words ?? null, timing: e === undefined ? undefined : viewOf(e) });

  /**
   * A step (and "back to the original"): the page asks for a TOTAL, and the difference to the total held is asked of the
   * engine, in one request. A request sent twice, or from two devices, finds the total already there and moves nothing.
   */
  const step = async (kind: Kind, id: number, path: string, total: unknown, origin: unknown, reply: FastifyReply) => {
    if (typeof total !== 'number' || !Number.isInteger(total) || Math.abs(total) > MAX_TOTAL_MS) return refuse(reply, 'bad_total', 400);
    const l = await look(kind, id, path);
    if ('code' in l) return refuse(reply, l.code, l.status, l.words);
    const key = fileKey(path);
    const e = entryOf(key) ?? l.e;
    if (e.act) return refuse(reply, 'busy', 409, undefined, e);
    // Asked from a count that began again since (a cut move, a re-time that changed the speed): nothing is moved, the window reads anew.
    if (origin !== e.origin) return refuse(reply, 'changed', 409, undefined, e);
    const delta = total - e.total;
    if (delta === 0) return { ok: true, timing: viewOf(e) };
    const at = Date.now();
    let mine = false;
    // The intent first (rule 1); refused when another act took the file meanwhile (one at a time, rule 4).
    const saved = write(key, (x) => (x && !x.act && x.origin === e.origin && x.total === e.total ? ((mine = true), { ...x, act: { kind: 'step', at, by: 'hand', target: total, delta } }) : undefined));
    if (!saved) return refuse(reply, 'refused', 500, 'the record could not be written');
    if (!mine) return refuse(reply, 'busy', 409, undefined, entryOf(key));
    const ours = (x: TimingEntry | null) => !!x && x.act?.kind === 'step' && x.act.at === at;
    try {
      await ctx.stack.bazarr().patch('/subtitles', { action: `shift_offset(h=0,m=0,s=0,ms=${delta})`, ...params(e, l.sub, path) }, STEP_LIMIT_MS);
    } catch (err) {
      const { HttpError } = await import('../engines/http.ts');
      if (err instanceof HttpError) {
        // The engine answered no: the file was not changed (its own words under Details).
        write(key, (x) => (ours(x) ? { ...x!, act: undefined, last: { what: 'refused', at: Date.now(), by: 'hand' } } : undefined));
        logLine('step', 'hand', delta, 'refused');
        const words = `${err.status}: ${String(err.body ?? '').slice(0, 300)}`;
        return refuse(reply, err.status === 500 && /not found/i.test(err.body ?? '') ? 'gone' : 'refused', err.status === 500 && /not found/i.test(err.body ?? '') ? 404 : 502, words, entryOf(key));
      }
      // No answer (cut, or past its limit): the engine may have moved the file or not. Not known (rule 6).
      write(key, (x) => (ours(x) ? { ...x!, act: undefined, known: false, why: 'no_answer', total: 0, origin: nextOrigin(x!.origin), adopt: true, also: undefined, last: { what: 'unknown', at: Date.now(), by: 'hand' } } : undefined));
      logLine('step', 'hand', delta, 'unknown');
      app.log.info(`Subtitles timing: a move of ${key} got no answer (${String(err).slice(0, 200)}): how far it stands is not known now`);
      return refuse(reply, 'no_answer', 504, undefined, entryOf(key));
    }
    const size = await sizeAfter(kind, id, path);
    write(key, (x) => (ours(x) ? { ...x!, act: undefined, total, size, also: undefined, adopt: size == null ? true : undefined, last: { what: 'moved', at: Date.now(), by: 'hand' } } : undefined));
    logLine('step', 'hand', delta, 'moved');
    app.log.info(`Subtitles timing: ${key} moved by ${delta} ms (now ${total} ms from its count)`);
    scan(kind, path);
    return { ok: true, timing: viewOf(entryOf(key)) };
  };

  /** A re-time out anywhere (one at a time for the whole install: it reads a whole video from the disk). */
  const retimeOut = () => Object.entries(entries()).find(([, e]) => e.act?.kind === 'retime') ?? null;

  /**
   * Asks the engine for a re-time (the intent saved first). The job list and the history are read right before, so that
   * the job and the result found later are this request's own; either unread, and nothing is asked. Both are read side
   * by side, 10 s each, and the ask has 60 s, one try each: with the list read before (10 s), a re-time's request ends
   * within 85 s, before a tunnel from away cuts it at 100 s.
   */
  const askRetime = async (key: string, e: TimingEntry, sub: Sub, path: string, by: 'hand' | 'auto', maxOffset: number, again?: TimingAct): Promise<{ code: string; status: number; words?: string } | null> => {
    const [jobs, hist] = await Promise.all([allJobs(LIST_LIMIT_MS), again ? Promise.resolve([] as Hist[]) : readHistory(e.kind, e.id, LIST_LIMIT_MS)]);
    if (!jobs || !hist) return { code: 'refused', status: 502, words: 'the subtitle engine did not answer' };
    if (ctx.paused()) return { code: ctx.paused()!, status: 503 };
    // Read again after the reads (rule 3): a download of this file's language that began meanwhile holds the ask.
    if (ctx.downloading?.(e.kind, e.id, sub.code2)) return { code: 'busy', status: 409 };
    const at = Date.now();
    // What the history holds of this file's re-times now: the result found later is the entry new since (the first ask's note).
    const histBefore = again?.histBefore ?? noteOf(hist, path);
    let mine = false;
    const ok = write(key, (x) => {
      if (!x || x.origin !== e.origin) return undefined;
      if (again ? !(x.act?.kind === 'retime' && x.act.at === again.at) : !!x.act || !!retimeOut()) return undefined;
      mine = true;
      return { ...x, act: { kind: 'retime', at, waitFrom: at, by, maxOffset, jobsBefore: jobs.map((j) => j.job_id), histBefore, jobId: null, progress: null, asks: (again?.asks ?? 0) + 1 } };
    });
    if (!ok) return { code: 'refused', status: 500, words: 'the record could not be written' };
    if (!mine) return { code: retimeOut()?.[0] === key || entryOf(key)?.act ? 'busy' : 'retime_busy', status: 409 };
    try {
      await ctx.stack.bazarr().patch('/subtitles', { action: 'sync', ...params(e, sub, path), max_offset_seconds: maxOffset, no_fix_framerate: 'True' }, STEP_LIMIT_MS);
    } catch (err) {
      const { HttpError } = await import('../engines/http.ts');
      if (err instanceof HttpError) {
        write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === at ? { ...x, act: undefined, last: { what: 'refused', at: Date.now(), by } } : undefined));
        logLine('retime', by, null, 'refused');
        if (by === 'auto') ctx.onAutoEnd?.(key, { what: 'refused', at: Date.now(), by });
        return { code: 'refused', status: 502, words: `${err.status}: ${String(err.body ?? '').slice(0, 300)}` };
      }
      // It may have reached the engine: the following decides from the job list and the history (never asked twice at once).
      app.log.info(`Subtitles timing: the re-time of ${key} did not come back (${String(err).slice(0, 200)}): followed by its job`);
    }
    app.log.info(`Subtitles timing: re-time of ${key} asked (${by}, at most ${maxOffset} s)`);
    return null;
  };

  /**
   * The end of a re-time, from the engine's history entry (or none). The file's listed size is read again at every end:
   * the next look then knows the file as it is now.
   */
  const endRetime = async (key: string, e: TimingEntry, path: string, entry: Hist | null, gaveUp: boolean) => {
    const act = e.act!;
    const r = entry ? parseRetime(entry.description) : null;
    const size = await sizeAfter(e.kind, e.id, path);
    const notKnown = (what: TimingEnd['what'], why: TimingEntry['why']) => ({ end: { what, at: Date.now(), by: act.by } as TimingEnd, change: { known: false, why, total: 0, origin: nextOrigin(e.origin) } as Partial<TimingEntry> });
    let end: TimingEnd;
    let change: Partial<TimingEntry>;
    if (gaveUp) {
      // Core stopped following it (lost twice, or not seen ended within 30 minutes): whether the file moved is not known.
      ({ end, change } = notKnown('gaveUp', 'gaveup'));
    } else if (act.replaced || (!entry && size != null && e.size != null && !sameFile(e, size))) {
      // Another file was put in its place under the job (the job then puts the old file, re-timed, back over it), or the
      // file changed with no result written: how far it stands from its original timing is not known.
      ({ end, change } = notKnown('gone', 'gone'));
    } else if (r && Math.abs(r.y - 1) < 0.005) {
      const ms = Math.round(r.x * 1000);
      end = { what: Math.abs(ms) < SAME_UNDER_MS ? 'same' : 'retimed', ms, at: Date.now(), by: act.by };
      change = { total: e.total + ms };
    } else if (entry) {
      // Another speed, or a text not understood: how far it stands is not known.
      ({ end, change } = notKnown('unknown', 'retime'));
    } else {
      end = { what: 'noResult', at: Date.now(), by: act.by };
      change = {};
    }
    const done = write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === act.at ? { ...x, ...change, act: undefined, size, also: undefined, adopt: size == null ? true : undefined, last: end } : undefined));
    if (!done) return;
    logLine('retime', act.by, end.ms ?? null, end.what);
    app.log.info(`Subtitles timing: re-time of ${key} ended: ${end.what}${end.ms != null ? ` (${end.ms} ms)` : ''}`);
    if (act.by === 'auto') ctx.onAutoEnd?.(key, end);
    if (end.what !== 'noResult' && end.what !== 'gaveUp') scan(e.kind, path);
  };

  /**
   * One look at the re-time out (the line's timer and every look of a window): its job followed by its name, its end
   * read from the history entry written after it was asked. Every wait has its end: lost once, asked again; lost twice,
   * or not seen ended within 30 minutes (time it could not run not counted), "not known".
   */
  let following: Promise<void> | null = null;
  const follow = () => {
    if (!following) following = followOnce().catch((err) => app.log.warn(`Subtitles timing: a look at a re-time failed: ${err}`)).finally(() => (following = null));
    return following;
  };
  const followOnce = async () => {
    const out = retimeOut();
    if (!out) return;
    const [key, e0] = out;
    const now = Date.now();
    const blocked = !!ctx.paused() || ctx.watching() !== false;
    if (blocked) {
      // Its time does not count while it may not run (asked again only when nobody watches and subtitles run).
      if (now - (e0.act!.waitFrom ?? e0.act!.at) > 60_000) write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === e0.act!.at ? { ...x, act: { ...x.act, waitFrom: Math.max(x.act.waitFrom ?? x.act.at, now - 30_000) } } : undefined));
      if (ctx.paused()) return;
    }
    // The folder is read only for a file the engine does not list (a listed file's re-time reads the engine's list alone).
    const item = await readSubs(e0.kind, e0.id, undefined, e0.beside ? 'all' : 'none');
    const jobs = await allJobs();
    if (!item || !jobs || ctx.paused()) return;
    const e = entryOf(key);
    if (!e?.act || e.act.kind !== 'retime' || e.act.at !== e0.act!.at) return;
    const act = e.act;
    const sub = item.subs.find((s) => !!s.path && fileKey(s.path) === key);
    // Not listed by the engine while the folder could not be read (a disk that is away, a slow one): a file beside the
    // video may be there all the same. Waited for, within the re-time's own limit (rule 7).
    if (!sub && !item.folderRead && now - Math.max(e.act.waitFrom ?? e.act.at, bootAt) <= RETIME_LIMIT_MS) return;
    /** What this look seems to say of a file the engine does not list is concluded only by a second look, a little later (`DOUBT_MS`). */
    const oneMoreLook = (what: 'away' | 'changed') => {
      if (!e.beside) return false;
      const since = act.doubt?.what === what ? act.doubt.at : null;
      if (since != null && now - since >= DOUBT_MS) return false;
      if (since == null) write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === act.at ? { ...x, act: { ...x.act, doubt: { what, at: now } } } : undefined));
      return true;
    };
    // The engine removes the old file and then names the new one: a look between the two finds neither.
    if (!sub && oneMoreLook('away')) return;
    // The file is no longer listed (deleted, renamed): nothing more can be read of it; it changed during the re-time.
    if (!sub) {
      const gone = write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === act.at ? { ...x, act: undefined, known: false, why: 'gone', total: 0, origin: nextOrigin(x.origin), adopt: true, also: undefined, last: { what: 'gone', at: Date.now(), by: act.by } } : undefined));
      if (gone) logLine('retime', act.by, null, 'gone');
      if (gone && act.by === 'auto') ctx.onAutoEnd?.(key, { what: 'gone', at: Date.now(), by: act.by });
      return;
    }
    const path = sub.path!;
    const job = act.jobId != null ? jobs.find((j) => j.job_id === act.jobId && isRetimeOf(j, path)) : jobs.filter((j) => !(act.jobsBefore ?? []).includes(j.job_id) && isRetimeOf(j, path)).sort((a, b) => b.job_id - a.job_id)[0];
    const counted = now - Math.max(act.waitFrom ?? act.at, bootAt);
    if (job && active(job) && job.job_name.startsWith('Syncing')) {
      const progress = job.progress_max ? Math.round(((job.progress_value ?? 0) / job.progress_max) * 100) : null;
      if (counted > RETIME_LIMIT_MS) return void (await endRetime(key, e, path, null, true));
      // The listed size changed under the running job. Its own end writes the file, then its history entry, then lists
      // the file anew, and only then is renamed "Synced": a size changed with an entry new since the ask is that end.
      // With no new entry, another file was put in its place (the engine's own search): the end is then not counted.
      const size = typeof sub.file_size === 'number' ? sub.file_size : null;
      const odd = !act.replaced && size != null && e.size != null && !sameFile(e, size);
      if (odd) {
        const hist = await readHistory(e.kind, e.id);
        // A file the engine does not list shows its new size the moment the engine named it, before its history entry
        // is written: with no entry yet, one more look decides.
        if (hist && !newEntry(hist, path, act.histBefore) && !oneMoreLook('changed')) {
          write(key, (x) => (x?.act?.kind === 'retime' && x.act.at === act.at ? { ...x, act: { ...x.act, replaced: true } } : undefined));
          app.log.info(`Subtitles timing: the file of ${key} changed under its re-time: how far it stands will not be known`);
        }
      }
      // The file is there and as it was: a doubt of a look before is over.
      const calm = !odd && act.doubt != null;
      if (act.jobId !== job.job_id || act.progress !== progress || act.goneAt != null || calm) write(key, (x) => (x?.act?.at === act.at ? { ...x, act: { ...x.act!, jobId: job.job_id, progress, goneAt: undefined, ...(calm ? { doubt: undefined } : {}) } } : undefined));
      return;
    }
    // Undefined: the history could not be read (waited for); null: no entry new since the ask.
    const readEnd = async () => {
      const hist = await readHistory(e.kind, e.id);
      if (!hist) return undefined;
      return newEntry(hist, path, act.histBefore);
    };
    if (job) {
      // Ended (its name says so, or its status): the result is in the history, or there is none (no file was made).
      const entry = await readEnd();
      if (entry === undefined) return counted > RETIME_LIMIT_MS ? endRetime(key, e, path, null, true) : undefined;
      return endRetime(key, e, path, entry, false);
    }
    // Not listed. Seen before: lost after 20 s; never seen: looked at a minute after it was asked.
    if (act.jobId != null && act.goneAt == null) return void write(key, (x) => (x?.act?.at === act.at ? { ...x, act: { ...x.act!, goneAt: now } } : undefined));
    if (act.jobId != null ? now - act.goneAt! < LOST_AFTER_MS : now - Math.max(act.at, bootAt) < UNSEEN_AFTER_MS) return;
    const entry = await readEnd();
    if (entry === undefined) return counted > RETIME_LIMIT_MS ? endRetime(key, e, path, null, true) : undefined;
    if (entry) return endRetime(key, e, path, entry, false);
    if ((act.asks ?? 1) >= 2 || counted > RETIME_LIMIT_MS) return endRetime(key, e, path, null, true);
    // Lost (stopped or restarted) or never reached it: asked once more, when it may run.
    if (blocked) return;
    const cur = entryOf(key);
    if (cur?.act?.at !== act.at) return;
    await askRetime(key, cur, sub, path, act.by, act.maxOffset ?? 30, act);
  };

  /** A re-time asked by hand: refused while somebody watches (or that cannot be told), and while another one is out. */
  const retime = async (kind: Kind, id: number, path: string, reply: FastifyReply) => {
    const watching = ctx.watching();
    if (watching !== false) return refuse(reply, 'watching', 409);
    const l = await look(kind, id, path);
    if ('code' in l) return refuse(reply, l.code, l.status, l.words);
    const key = fileKey(path);
    if (l.e.act) return refuse(reply, 'busy', 409, undefined, l.e);
    // A download of this file's language is out: nothing is asked of the engine (another change of this file is in progress).
    if (ctx.downloading?.(kind, id, l.sub.code2)) return refuse(reply, 'busy', 409, undefined, l.e);
    if (retimeOut()) return refuse(reply, 'retime_busy', 409, undefined, l.e);
    if (ctx.watching() !== false) return refuse(reply, 'watching', 409);
    const no = await askRetime(key, l.e, l.sub, path, 'hand', 30);
    if (no) return refuse(reply, no.code, no.status, no.words, entryOf(key));
    return { ok: true, timing: viewOf(entryOf(key)) };
  };

  /** A re-time owed after a translation, asked by the line (`max_offset_seconds=10`). Null when asked; else why not now. */
  const retimeAuto = async (kind: Kind, id: number, path: string): Promise<string | null> => {
    if (retimeOut()) return 'retime_busy';
    if (ctx.watching() !== false) return 'watching';
    const l = await look(kind, id, path);
    if ('code' in l) return l.code;
    if (l.e.act || ctx.downloading?.(kind, id, l.sub.code2)) return 'busy';
    const no = await askRetime(fileKey(path), l.e, l.sub, path, 'auto', 10);
    return no ? no.code : null;
  };

  /** The timing of every `.srt` file of a title: those the engine lists and those beside the video it does not (the size rule applied first). */
  const filesOf = async (kind: Kind, id: number) => {
    const r = await readSubs(kind, id, undefined, 'all');
    if (!r) return null;
    if (retimeOut()) await follow();
    const files = r.subs.filter((s) => isSrt(s.path)).map((s) => ({ path: s.path!, ...(s.beside ? { beside: true as const, code2: s.code2 } : {}), ...viewOf(ctx.paused() ? entryOf(fileKey(s.path!)) : settle(kind, id, s)) }));
    // `folderRead` false: the video's folder could not be read, so a file the engine does not list may be missing
    // from `files` and still be there (the window keeps what it showed and says the disk did not answer).
    return { files, folderRead: r.folderRead };
  };

  /**
   * A re-time of one of the title's files is out (`which` picks the files): a download of its language, a delete of it
   * and a translation are refused meanwhile, since the job's end puts the old file, re-timed, in place of a new one.
   */
  const retimeOn = (kind: Kind, id: number, which: (e: TimingEntry, key: string) => boolean) =>
    Object.entries(entries()).some(([key, e]) => e.kind === kind && e.id === id && e.act?.kind === 'retime' && which(e, key));

  /**
   * A translation that ended, a delete, a download: the records of the title's files they replace start anew. Never
   * the record of a file the engine does not list (`beside`): the engine replaces only its own files, and that file's
   * count would be called "original" while it stands where the owner moved it.
   */
  const forget = (kind: Kind, id: number, which: (e: TimingEntry, key: string) => boolean) => {
    for (const [key, e] of Object.entries(entries())) if (e.kind === kind && e.id === id && !e.act && !e.beside && which(e, key)) write(key, (x) => (x && !x.act ? null : undefined));
  };

  /** A step or a re-time of this file (a path as the engines see it) is out: nobody else writes the file meanwhile. */
  const actOut = (path: string) => !!entryOf(fileKey(path))?.act;

  /**
   * CineHarbor itself is about to rewrite this file (told right before the write), with the same cues at the same times, from this size to that one (the tidy of
   * a Hebrew file's direction marks). The size in the record stays what the engine listed; the size written is noted
   * beside it (`also`), so that neither the old size still listed nor the new one is read as "another file" and the
   * owner's count is kept. Nothing is taken while an act is out (its end reads the size itself), after a cut act (the
   * next size listed is taken anyway), or when `from` is not the file as the record knows it.
   */
  const rewritten = (path: string, from: number, to: number) => {
    write(fileKey(path), (e) => {
      if (!e || e.act || e.adopt || e.size == null) return undefined;
      const also = e.also ?? [];
      if ((also.at(-1) ?? e.size) !== from) return undefined;
      // The last four are enough: the engine lists a file again long before CineHarbor rewrites it a fifth time.
      return { ...e, also: [...also, to].slice(-4) };
    });
  };

  /**
   * The write `rewritten` was told of did not happen (the tidy tells the size to come BEFORE it writes, so that a stop
   * of Core between the write and the telling cannot lose the count): the size noted for it is taken back, when it
   * is still the last one noted and the file as the record knows it is still `from`.
   */
  const notRewritten = (path: string, from: number, to: number) => {
    write(fileKey(path), (e) => {
      const also = e?.also ?? [];
      if (!e || e.act || also.at(-1) !== to || (also.at(-2) ?? e.size) !== from) return undefined;
      return { ...e, also: also.length > 1 ? also.slice(0, -1) : undefined };
    });
  };

  return { step, retime, retimeAuto, follow, filesOf, forget, retimeOn, retimeOut, entries, viewOf, actOut, rewritten, notRewritten };
}
