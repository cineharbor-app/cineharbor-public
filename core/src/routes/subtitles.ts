import fsp from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { StackManager } from '../stack/manager.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { SubtitleResult } from '../engines/bazarr.ts';
import { MIN_SUB_BYTES, imageFailure, namesOwnFile, translationJobFor, translationSources } from '../engines/gemini.ts';
import { TRANSLATIONS_KEY, changeTranslation, cutText, isEnded, isOwnFile, noteOwnFile, ownFileOf, readTranslations, unreadableFailure, type TranslationEntry, type TranslationRecord } from '../engines/translations.ts';
import { TEXT_CODECS, englishFileFor, extractEnglish, lookEnglishTracks } from '../engines/subextract.ts';
import { fileKey, isSrt, type TimingEnd } from '../engines/subtiming.ts';
import { timingMachine } from './subtiming.ts';
import { rtlTrialRoutes } from './rtltrial.ts';
import { allResting, readSites } from '../engines/subsites.ts';
import { ocrEnded, type FlightAsk, type FlightReading, type OcrEntry } from '../engines/subocr.ts';
import { ocrMachine, type HandOver, type OcrMachine } from './subocr.ts';
import { readMarksMode } from '../engines/submarks.ts';

/**
 * The parts of the translation start that reach outside Core, replaced by tests: a command inside the subtitle
 * engine's container, whether a title's folder is on a disk that is there, the engine's restart (docker, then its wait
 * until it answers). `idle` (until no turn of the line is out) and `tick` (a turn of the line, as its timer makes one)
 * are filled in by the routes.
 */
export interface TranslateParts {
  /**
   * The Hebrew and English `.srt` files beside a video (its path as the engines see it), read from the folder on the
   * Mac (engines/subbeside.ts); null when the folder could not be read. For the timing of a file the engine does not list.
   */
  beside?: (video: string) => Promise<import('../engines/subbeside.ts').BesideFile[] | null>;
  exec?: (args: string[], limitMs: number) => Promise<string>;
  folderThere?: (containerFolder: string) => boolean | null;
  /** A path as the engines see it, as the Mac names it; null when no library folder is set (the punctuation trial writes there itself). */
  hostPath?: (containerPath: string) => string | null;
  /** Whether a folder is on a disk of the library's list at all (false: on none; null: no library folder set). */
  inLibrary?: (containerFolder: string) => boolean | null;
  restartEngine?: () => Promise<void>;
  idle?: () => Promise<void>;
  tick?: () => Promise<void>;
  /** Until no step of the reading of picture subtitles is out (tests). */
  ocrIdle?: () => Promise<void>;
  /** Somebody watches (Viewing mode); null when it cannot be told. A re-time to the sound reads the whole video from the disk. */
  watching?: () => boolean | null;
  /**
   * Given back by the routes, for the one writer of subtitle files (engines/rtl.ts): whether a timing act of a file is
   * out (then nobody else writes it), and the timing machine told that CineHarbor itself rewrote a file.
   */
  timing?: { actOut: (path: string) => boolean; rewritten: (path: string, from: number, to: number) => void; notRewritten: (path: string, from: number, to: number) => void };
  /** The engine's own record of the sites' rests, and its container's clock (engines/subsites.ts reads them on the Mac). */
  restsFile?: () => string | null;
  engineZone?: () => string | null;
  /**
   * Reading picture subtitles as text (routes/subocr.ts): CineHarbor's work folder on the Mac and as the subtitle engine
   * sees it, and docker on the Mac (the reader's own container). Not given (a test of something else): no reading, and a
   * film whose English tracks are pictures ends as before.
   */
  ocr?: { root: string; containerRoot: string; docker: (args: string[], limitMs: number) => Promise<string>; watchEveryMs?: number };
  /**
   * Given back by the routes once the reading is wired: an offline copy's request for a reading of its film's English
   * picture subtitles, and how it stands (docs 11.28 F16).
   */
  reading?: {
    ask: (a: { kind: 'movie' | 'episode'; id: number; title: string; page: string | null; file: string; since: number; lang?: 'he' | 'en' }) => Promise<FlightAsk>;
    now: (kind: 'movie' | 'episode', id: number, askedAt: number) => FlightReading | null;
  };
}

/** A state store in memory, for routes built without one (the record then lasts as long as this run). */
const memoryState = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
};

const bool = (v: unknown) => v === true || v === 'True' || v === 'true';

const view = (r: SubtitleResult) => ({
  provider: r.provider,
  subtitle: r.subtitle,
  language: r.language,
  hi: bool(r.hearing_impaired),
  forced: bool(r.forced),
  score: r.score,
  releases: r.release_info ?? [],
  uploader: r.uploader ?? null,
  matches: r.matches ?? [],
  missing: r.dont_matches ?? [],
  originalFormat: bool(r.original_format),
});

interface BazarrSub {
  code2: string;
  name: string;
  path: string | null;
  forced: boolean;
  hi: boolean;
}

export async function subtitleRoutes(
  app: FastifyInstance,
  opts: {
    stack: StackManager;
    secrets: SecretsStore;
    state?: StateStore;
    /** `writerDone`: the folder's new subtitle file is known to be whole (a translation that ended): marked at once. */
    scanFolder?: (kind: 'movie' | 'tv', containerFolder: string, writerDone?: boolean) => Promise<void>;
    /** Plex reads again the titles whose files are in this folder (their subtitle list with them). */
    refreshFolder?: (kind: 'movie' | 'tv', containerFolder: string) => Promise<void>;
    /**
     * A title's subtitles were just read for the owner (its window was opened): its folder is handed over for a look
     * at its Hebrew subtitle files' marks. Answers at once; the look itself is the marks machine's (9.22).
     */
    lookFolder?: (kind: 'movie' | 'tv', containerFolder: string) => void;
    askPlexScan?: (kind: 'movie' | 'tv', containerFolder: string) => Promise<void>; parts?: TranslateParts;
  },
) {
  const { stack, secrets } = opts;

  /**
   * Bazarr is stopped on purpose: for the length of a library copy (system/movecap.ts, days) or while the
   * engines are held (a switch, "Stop everything", a disk taken away). Every subtitle request then says
   * so, instead of a failed read the dialog showed as "no subtitles", and nothing here may start Bazarr
   * or queue a translation it would lose. The saved accounts and key need no Bazarr and stay reachable.
   */
  const paused = () => (opts.state?.get<boolean>('migrate.bazarrStopped') ? 'subtitles_paused_copy' : stack.holds().length ? 'subtitles_paused_held' : null);
  app.addHook('onRequest', async (req, reply) => {
    // The list of translations says itself what it cannot know while subtitles are stopped (Home asks it). A tap on
    // Translate asks it itself, after it looked at the record: a title already in the line is told it goes on.
    const url = req.url.split('?')[0];
    if (/^\/api\/subtitles\/(accounts|gemini|translations)$/.test(url)) return;
    if (req.method === 'POST' && /^\/api\/subtitles\/(movie|episode)\/\d+\/translate$/.test(url)) return;
    // A reading of picture subtitles says itself how it stands (it waits while subtitles are stopped), and its file is CineHarbor's.
    if (req.method === 'GET' && /^\/api\/subtitles\/(movie|episode)\/\d+\/ocr(\/file)?$/.test(url)) return;
    // A reading can be stopped also while subtitles are stopped (it waits then, and the owner may not want it any more).
    if (req.method === 'POST' && /^\/api\/subtitles\/(movie|episode)\/\d+\/ocr\/stop$/.test(url)) return;
    const why = paused();
    if (why) return reply.code(503).send({ error: why });
  });

  /**
   * Sends the subtitle settings to Bazarr. False when it is stopped on purpose (no 2-minute wait for an
   * engine that will not answer: from away the tunnel cuts it at 100 s) or did not take them. They are
   * kept either way and marked as owed: Self-heal sends them within minutes of Bazarr being back.
   */
  const applySettings = async () => {
    const sent = paused() ? false : await stack.configureSubtitles().then(() => true, () => false);
    if (!sent) stack.subtitlesPending = true;
    return sent;
  };

  app.get('/api/subtitles/accounts', async () => {
    const s = secrets.get();
    return { opensubtitles: !!s.opensubtitlesUsername, opensubtitlesUsername: s.opensubtitlesUsername ?? '', ktuvit: !!s.ktuvitEmail, ktuvitEmail: s.ktuvitEmail ?? '', subdl: !!s.subdlApiKey, subsource: !!s.subsourceApiKey, gemini: !!s.geminiApiKey, geminiModel: s.geminiModel ?? null };
  });

  app.post<{ Body: { opensubtitlesUsername?: string; opensubtitlesPassword?: string; ktuvitEmail?: string; ktuvitHashedPassword?: string; subdlApiKey?: string; subsourceApiKey?: string } }>(
    '/api/subtitles/accounts',
    async (req) => {
      const b = req.body ?? {};
      const patch: Record<string, string | undefined> = {};
      for (const k of ['opensubtitlesUsername', 'opensubtitlesPassword', 'ktuvitEmail', 'ktuvitHashedPassword', 'subdlApiKey', 'subsourceApiKey'] as const) {
        if (b[k] !== undefined) patch[k] = b[k]!.trim();
      }
      secrets.set(patch);
      // Apply right away if the engines are running; otherwise it happens on the next start.
      return { ok: true, applied: await applySettings() };
    },
  );

  /** Gemini key for translating subtitles into Hebrew (on demand). Checked before it is saved; empty removes it. */
  app.post<{ Body: { key?: string } }>('/api/subtitles/gemini', async (req) => {
    const key = String(req.body?.key ?? '').trim();
    if (!key) {
      secrets.set({ geminiApiKey: undefined, geminiModel: undefined });
      return { ok: true, model: null, applied: await applySettings() };
    }
    const { checkGeminiKey } = await import('../engines/gemini.ts');
    const model = await checkGeminiKey(key);
    secrets.set({ geminiApiKey: key, geminiModel: model });
    return { ok: true, model, applied: await applySettings() };
  });

  /**
   * Bazarr asks every site and waits for the slowest (a site that does not answer is retried for a minute
   * or more). Capped at 80 s: longer, and the connection from a phone (through Cloudflare when away
   * from home) is cut, which showed as a bare "Failed to fetch".
   */
  const searchProviders = async (path: string) => {
    try {
      return await stack.bazarr().get<{ data: SubtitleResult[] }>(path, 80_000);
    } catch (err) {
      if (err instanceof Error && /timeout|aborted/i.test(err.message)) throw Object.assign(new Error('search_timeout'), { statusCode: 504 });
      // No site was asked: every one rests. Its own word, so the window says that and not "no subtitles" or a failure.
      if (allResting(err)) throw Object.assign(new Error('all_resting'), { statusCode: 503 });
      throw err;
    }
  };

  type Job = { job_id: number; job_name: string; status: string; progress_value?: number; progress_max?: number; progress_message?: string; last_run_time?: string | null };
  type Kind = 'movie' | 'episode';
  type Source = import('../engines/gemini.ts').TranslationSource;
  type Item = { subtitles: import('../engines/gemini.ts').BazarrSubEntry[]; path?: string; title?: string };
  type ItemRead = { data: Item[] };
  /** The record of the translations asked from here (stored): CineHarbor's own line, and what a window opened later, or Home, is told. */
  const store = opts.state ?? memoryState();
  /** The request's own write: one that fails answers the request with an error, and nothing is started. */
  const record = (key: string, change: (e: TranslationEntry | null) => TranslationEntry | null | undefined) => changeTranslation(store, key, change);
  /**
   * Every later write (the line, in the background): one that fails (a full disk, a locked database) is said in the
   * log and changes nothing else, and it never throws: an error thrown in the background would stop CineHarbor. False
   * when it failed: an intent that could not be saved is not acted on (rule 1).
   */
  const write = (key: string, change: (e: TranslationEntry | null) => TranslationEntry | null | undefined) => {
    try {
      record(key, change);
      return true;
    } catch (err) {
      app.log.warn(`Subtitles: the record of ${key} could not be written: ${err}`);
      return false;
    }
  };
  const entryOf = (key: string) => readTranslations(store)[key] ?? null;
  /** The entries not ended, oldest asked first (the order of the line). */
  const liveEntries = () =>
    Object.entries(readTranslations(store))
      .filter(([, e]) => !isEnded(e))
      .sort(([, a], [, b]) => a.askedAt - b.askedAt);
  /** With the engine: the request is being sent, was answered, or the track is being taken out of the video. */
  const isOut = (e: TranslationEntry) => e.phase === 'sending' || e.phase === 'started' || e.phase === 'extracting';
  /**
   * Downloads through CineHarbor that have not answered yet, by title and language (`*`: a page of before sent none, so
   * any language). Only in memory: a restart ends the request. A re-time of a file of that language is not asked meanwhile.
   */
  const downloading = new Map<string, number>();
  const downloadMark = (kind: 'movie' | 'episode', id: number, lang: string | undefined) => `${kind}:${id}:${lang || '*'}`;
  const whileDownloading = async <T>(kind: 'movie' | 'episode', id: number, lang: string | undefined, run: () => Promise<T>): Promise<T> => {
    const mark = downloadMark(kind, id, lang);
    downloading.set(mark, (downloading.get(mark) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const n = (downloading.get(mark) ?? 1) - 1;
      if (n > 0) downloading.set(mark, n);
      else downloading.delete(mark);
    }
  };
  /** The timing of subtitle files (routes/subtiming.ts): its own record, its own one-at-a-time rules, followed by this line's timer. */
  const timing = timingMachine({
    app,
    stack,
    store,
    paused,
    // Not wired (a test, or a build without Viewing mode): nobody can be said to watch, so a re-time is not asked.
    watching: () => (opts.parts?.watching ? opts.parts.watching() : null),
    translating: (kind, id) => {
      const e = entryOf(`${kind}:${id}`);
      return !!e && !isEnded(e);
    },
    downloading: (kind, id, lang) => downloading.has(downloadMark(kind, id, lang)) || downloading.has(downloadMark(kind, id, undefined)),
    scanFolder: opts.scanFolder,
    beside: opts.parts?.beside,
    onAutoEnd: (fileK, end) => {
      for (const [key, e] of Object.entries(readTranslations(store)))
        if (e.retime?.state === 'out' && e.retime.file === fileK) write(key, (x) => (x?.retime?.state === 'out' && x.retime.file === fileK ? { ...x, retime: { ...x.retime, state: 'done', end: end.what, ms: end.ms ?? null, at: end.at } } : undefined));
    },
  });
  const text = (j: Job) => `${j.job_name} ${j.progress_message ?? ''}`;
  const fullHebrew = (subs: { code2: string; forced?: boolean; path: string | null; file_size?: number }[] | undefined) =>
    (subs ?? []).some((s) => s.code2 === 'he' && !s.forced && !!s.path && (s.file_size ?? MIN_SUB_BYTES) >= MIN_SUB_BYTES);
  /** Bazarr's jobs; null when it could not list them (busy, restarting): that is not "no jobs". */
  const allJobs = async () => (await stack.bazarr().get<{ data: Job[] }>('/system/jobs').catch(() => null))?.data ?? null;
  const isTranslation = (j: Job) => /translat/i.test(j.job_name);
  const active = (j: Job) => j.status === 'pending' || j.status === 'running';
  /** The gate (I1): any translation the engine has waiting or running, ours or anybody's. */
  /**
   * A translation by its name, or a row the engine calls "Extracted …": a translation carries that name while the
   * engine reads its source (17 November 2026), so one begun in the engine's own screens is seen in its first minute
   * too. An extraction that is no translation closes the gate for as long as it runs, which is short.
   */
  const busyWith = (jobs: Job[]) => jobs.filter((j) => active(j) && (isTranslation(j) || /^Extracted\b/.test(j.job_name)));
  /**
   * A translation, and of this item's files: a stranger only when its text names another title's video
   * or subtitle file. Any other "/" says nothing: a failure's reason often holds a web address (Google's,
   * in a quota error) or a temporary file Bazarr made, and dropping the job for it hid the reason and
   * lost the move to the next source.
   */
  const ours = (j: Job, stem: string | undefined) => isTranslation(j) && noStranger(j, stem);
  /** The job's text names this item's files, or no title's file at all (a web address or a temporary file says nothing). */
  const noStranger = (j: Job, stem: string | undefined) => {
    const t = text(j);
    if (!stem || namesOwnFile(t, stem)) return true;
    const files = t.replace(/[a-z]+:\/\/\S*|\/tmp\/\S*/gi, ' ');
    return !/\/[^/]+?\.(srt|ass|ssa|sub|sup|vtt|idx|mkv|mp4|m4v|avi|ts|mov|wmv)\b/i.test(files);
  };
  /**
   * The engine could not take a picture track out of the video: its job is renamed with the failure itself ("Failed to
   * extract an image-based embedded subtitles track hdmv_pgs_subtitle in <the video>", 29 November 2026), so it is no
   * translation by its name. Never one that names another title's file.
   */
  const imageJob = (j: Job, stem: string | undefined) => j.status === 'failed' && !isTranslation(j) && imageFailure(text(j)) && noStranger(j, stem);
  /** The engine could not take a track out of the video: no translation by its name, and its text says so. */
  const unreadableJob = (j: Job) => j.status === 'failed' && !isTranslation(j) && !!unreadableFailure(text(j));
  /**
   * How a job failed when its source could not be used: an image track, or a track the engine cannot read. The second
   * only for a request from a track inside the video (`track`): a translation from a file that fails with similar words
   * is a failed translation, said with its own words.
   */
  const failureOf = (j: Job, track: boolean): 'image' | { codec: string | null } | null => {
    if (j.status !== 'failed') return null;
    if (imageFailure(text(j))) return 'image';
    return track && !isTranslation(j) ? unreadableFailure(text(j)) : null;
  };
  /** The window's code for a request whose every source failed: a track it cannot read is said before an image (it has a way on). */
  const finalCode = (t: NonNullable<TranslationEntry['failedAs']>, search?: TranslationEntry['enSearch']) =>
    t.unreadable.length
      ? { message: 'source_unreadable', codec: t.unreadable.find((c) => !!c) ?? null }
      : t.image
        ? { message: imageEnd(search), codec: null }
        : { message: 'no_source_subtitle', codec: null };
  /** Every English track a picture: the end says what the search of the sites for an English text subtitle found. */
  const imageEnd = (search?: TranslationEntry['enSearch']) =>
    search?.state === 'none' ? 'image_no_english' : search?.state === 'resting' ? 'image_sites_resting' : search?.state === 'failed' || search?.state === 'out' ? 'image_search_failed' : search?.state === 'got' ? 'image_english_not_found' : 'source_is_image';
  /** An ended translation, written into the record with its reason (and the engine's own words for "Details"). */
  const fail = (key: string, reason: string, words?: string | null, codec?: string | null) => {
    const now = Date.now();
    write(key, (e) => (e && !isEnded(e) ? { ...e, phase: 'failed', phaseAt: now, endedAt: now, reason, words: words ? cutText(words, 500) : undefined, codec: codec ?? null, seen: undefined } : undefined));
    app.log.info(`Subtitles: the translation of ${key} failed: ${reason}${codec ? ` (${codec})` : ''}${words ? ` — ${cutText(words, 200)}` : ''}`);
  };
  /**
   * The video's path without its extension, up to the dot: "…/Show - S01E01." is in the names of this
   * episode's own subtitles and video. Not its folder: the episodes of a season share one, and a
   * folder match took episode 1's job for episode 2's.
   */
  const stemOf = (p?: string) => p?.replace(/\.[^./]*$/, '.');
  const queryOf = (kind: Kind, id: number) => (kind === 'movie' ? `/movies?radarrid[]=${id}` : `/episodes?episodeid[]=${id}`);
  /** The item as the engine lists it; null when it did not answer (that tells nothing). */
  const readItem = async (kind: Kind, id: number): Promise<Item | null> => {
    const r = await stack.bazarr().get<ItemRead>(queryOf(kind, id)).catch(() => null);
    return r ? (r.data[0] ?? { subtitles: [] }) : null;
  };
  /** A source's name in the record: a track by its number, a file by a hash of its path (no path of the library is kept). */
  const keyOf = (s: Source) => {
    if ('subtitlesId' in s) return `track:${s.subtitlesId}`;
    let h = 0x811c9dc5;
    for (const ch of s.path) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return `file:${h.toString(16)}`;
  };
  /** What to translate from, best first: the file taken out of the video (once made), then the engine's own list. */
  const sourcesOf = (e: TranslationEntry, item: Item) => {
    const listed = translationSources(item.subtitles ?? []);
    // The file taken out of the video, or the English one downloaded from a site, under the engine's name beside the film.
    const made: Source[] = (e.made || e.fetched) && item.path ? [{ path: englishFileFor(item.path) }] : [];
    const all = [...made, ...listed];
    return all.filter((s, i) => all.findIndex((x) => keyOf(x) === keyOf(s)) === i);
  };
  /**
   * The engine's job of a request: by its number once known, while it is still this item's; before that, a job new since
   * the request (not listed right before it) that is this item's translation, or, for a track, the engine's failure to
   * read it. With the gate nothing else of CineHarbor's is with the engine, so a nameless new one is this request's.
   */
  const jobOf = (e: TranslationEntry, jobs: Job[], stem: string | undefined) => {
    if (e.jobId != null) {
      const j = jobs.find((x) => x.job_id === e.jobId);
      // A row that is not named like a translation is the request's own only while it is active: one that ended under
      // another name (a stranger's re-time of this title's file, after the engine restarted) is no translation's end.
      // A job that ENDED failed under its number is the request's end, with its reason, never a loss: the run seen before,
      // or, for a track, the engine's failure to read it (a picture, or a format it has no reader for), whatever the engine
      // renamed it (29 November 2026: each picture track's job was counted lost). Naming this item's files is not enough:
      // after an engine restart a stranger's re-time of this title's file can fail under the same number.
      const endedOwn = j?.status === 'failed' && (sameRun(e, j) || (!!e.track && (unreadableJob(j) || imageJob(j, stem))));
      return j && (ours(j, stem) || (active(j) && (sameRun(e, j) || namesFiles(j, stem))) || endedOwn || (!!e.track && unreadableJob(j))) ? j : null;
    }
    if (!e.jobsBefore) return null;
    const fresh = jobs.filter((j) => !e.jobsBefore!.includes(j.job_id)).sort((x, y) => y.job_id - x.job_id);
    return (
      fresh.find((j) => active(j) && ours(j, stem)) ??
      fresh.find((j) => ours(j, stem)) ??
      (e.track ? fresh.find((j) => unreadableJob(j) || imageJob(j, stem)) : undefined) ??
      // First seen when the engine had already renamed it ("Extracted …"): new since the request, running, on this item's files.
      fresh.find((j) => active(j) && namesFiles(j, stem)) ??
      null
    );
  };
  /**
   * The row under a request's job number is still that request's job, whatever the engine calls it now. A job is lost
   * only when its number is gone from the list; the name says nothing (the engine renames a translation "Extracted …"
   * while it reads the source, and Core used to count it lost there and send a second one beside it). The numbers start
   * again when the engine restarts, so the number alone is not enough either, and a stranger under it always started
   * AFTER the request (a start time before it proves nothing). Two things tell the same job from a stranger: the row's
   * start time is the one remembered when the job was first seen running, or its text names this item's own files.
   */
  const sameRun = (e: TranslationEntry, j: Job) => !!e.jobRun && j.last_run_time === e.jobRun;
  const namesFiles = (j: Job, stem: string | undefined) => !!stem && namesOwnFile(text(j), stem);
  /**
   * A request is sent again only this long after it may have left: after it was sent, after its error (Core's limit or a
   * cut connection: the engine may still be taking it in), after its answer when its job is never listed.
   */
  const RESEND_AFTER_MS = 60_000;
  /**
   * When these routes started. A request that was out when CineHarbor restarted was out until then (the old Core held it
   * open until it stopped): its minute counts from here too, or a request out for minutes would be sent again at the first
   * turn while the engine may still be taking it in.
   */
  const bootAt = Date.now();
  /** A request is sent at most this many times. */
  const MAX_SENDS = 3;
  /** Taking the track out of the video is begun at most this many times when the container did not run it. */
  const MAX_EXTRACT_RUNS = 3;
  /** A job seen before and missing from the lists read over this long was lost by the engine (stopped or restarted). */
  const LOST_AFTER_MS = 20_000;
  /** A request whose job the engine lost goes back into the line at most this many times; the next loss is the end. */
  const MAX_LOST = 2;
  /** A job the engine calls ended is given this long for its Hebrew file to be listed. */
  const ENDED_WAIT_MS = 60_000;
  const ENDED_NO_HEBREW = 'the subtitle engine ended the translation, but lists no Hebrew subtitle';
  /** A translation that waited in the line this long (subtitles stopped on purpose not counted) ends. */
  const QUEUED_MS = 12 * 3_600_000;
  type Verdict =
    | { act: 'wait'; show?: Job }
    | { act: 'mark'; what: 'goneAt' | 'endSeenAt'; show?: Job }
    | { act: 'requeue' }
    | { act: 'follow'; job: Job }
    | { act: 'done' }
    | { act: 'fail'; reason: string; words?: string }
    | { act: 'next'; how: 'image' | { codec: string | null } }
    | { act: 'resend' }
    | { act: 'send' };
  /**
   * What the line does with a record now, from a job list that was READ (and the item, null when it did not answer).
   * The one place that decides; the line acts on it, and a look says it (V3).
   */
  const verdictOf = (e: TranslationEntry, jobs: Job[], item: Item | null, now: number): Verdict => {
    const busy = busyWith(jobs);
    const stem = stemOf(item?.path);
    if (e.phase === 'queued') {
      // The engine runs a translation of this item's own files already (asked before this record, or in the engine's
      // own screens): it is followed, never a second one on the file.
      const own = translationJobFor(busy, stem);
      if (own) return { act: 'follow', job: own };
      return busy.length ? { act: 'wait' } : { act: 'send' };
    }
    const job = jobOf(e, jobs, stem);
    // With the gate, the active translation while a request is out is that request's job.
    if (job && active(job)) return { act: 'follow', job };
    if (job?.status === 'failed') {
      const how = failureOf(job, !!e.track);
      return how ? { act: 'next', how } : { act: 'fail', reason: 'failed_reason', words: text(job).trim() };
    }
    if (!item) return { act: 'wait' };
    if (fullHebrew(item.subtitles)) return { act: 'done' };
    if (job) {
      // The engine calls it done, yet the Hebrew file has a line or two (the source was nearly empty).
      if (item.subtitles.some((s) => s.code2 === 'he' && !s.forced && !!s.path)) return { act: 'fail', reason: 'translation_too_short' };
      // None listed: the engine may list the file a moment after it marks the job ended; a minute is given (X5).
      if (e.endSeenAt == null) return { act: 'mark', what: 'endSeenAt', show: job };
      if (now - e.endSeenAt < ENDED_WAIT_MS) return { act: 'wait', show: job };
      return { act: 'fail', reason: 'failed_reason', words: ENDED_NO_HEBREW };
    }
    // Its job was seen ended and is gone now (an engine restart inside the minute): the translation was made, so it is
    // never lost; it stays in the minute given for its Hebrew file (X5), and is not sent again.
    if (e.endSeenAt != null) return now - e.endSeenAt < ENDED_WAIT_MS ? { act: 'wait' } : { act: 'fail', reason: 'failed_reason', words: ENDED_NO_HEBREW };
    if (e.phase === 'started' && e.jobId != null) {
      // Seen, and now missing from lists that were read over 20 s, no Hebrew file: the engine lost it (its list starts
      // empty after every stop or restart). Back into the line, the same source asked again; the third loss is the end.
      // Going back sends nothing (the request has its own gate), so this waits for nothing else to end.
      if (e.goneAt == null) return { act: 'mark', what: 'goneAt' };
      if (now - e.goneAt < LOST_AFTER_MS) return { act: 'wait' };
      return (e.lost ?? 0) >= MAX_LOST ? { act: 'fail', reason: 'translation_cut' } : { act: 'requeue' };
    }
    // Something else runs: decided once the engine is free (a request is never judged while another one may be it).
    if (busy.length) return { act: 'wait' };
    // It may never have left (a restart in the middle, refused, cut on its way), or the engine answered and never listed
    // it: sent again, the same source, but only a minute after it may have left (the engine may still list it).
    // A request answered (`started`, its job never seen) keeps its minute from the answer: a restart tells nothing new of it.
    const from = e.phase === 'sending' ? Math.max(e.sentAt ?? 0, e.sendErrorAt ?? 0, bootAt) : e.phaseAt;
    if (now - from < RESEND_AFTER_MS) return { act: 'wait' };
    return (e.sends ?? 1) >= MAX_SENDS ? { act: 'fail', reason: 'translation_not_started', words: e.sendError } : { act: 'resend' };
  };
  /** What a followed job says, written into the record (the way back after a restart, and what is said while the engine is silent). */
  const noteOf = (j: Job) => ({
    seen: active(j) ? (j.status === 'pending' ? ('waiting' as const) : ('running' as const)) : undefined,
    progress: active(j) && j.progress_max ? Math.round(((j.progress_value ?? 0) / j.progress_max) * 100) : null,
  });
  /** The job's start time as the engine gives it, kept from the first time it is seen running (a waiting job has none of its own yet). */
  const runOf = (e: TranslationEntry, j: Job) => (e.jobId === j.job_id && e.jobRun ? e.jobRun : j.status === 'running' && j.last_run_time ? j.last_run_time : undefined);
  const noted = (e: TranslationEntry, j: Job) =>
    e.phase === 'started' && e.jobId === j.job_id && e.goneAt == null && e.seen === noteOf(j).seen && (e.progress ?? null) === noteOf(j).progress && e.jobRun === runOf(e, j);
  const noteJob = (key: string, e: TranslationEntry, j: Job) => {
    if (noted(e, j)) return;
    const { seen, progress } = noteOf(j);
    const now = Date.now();
    write(key, (x) => (x && x.askedAt === e.askedAt && !isEnded(x) ? { ...x, phase: 'started', phaseAt: x.phase === 'started' ? x.phaseAt : now, jobId: j.job_id, jobRun: runOf(x, j), seen, progress, goneAt: undefined } : undefined));
  };
  /** Runs a command inside the subtitle engine's container (tests replace it: a test never starts docker). */
  const exec =
    opts.parts?.exec ??
    (async (args: string[], limitMs: number) => {
      const { docker } = await import('../stack/docker.ts');
      return docker(['exec', 'cineharbor-bazarr', ...args], undefined, limitMs);
    });
  /** A file's SHA-1, read in the engine's container (10 s); null when it cannot be read. */
  const hashInEngine = async (containerPath: string): Promise<string | null> => {
    const out = await exec(['timeout', '-s', 'KILL', '10', 'sha1sum', containerPath], 15_000);
    const m = /^([0-9a-f]{40})\b/.exec(out.trim());
    return m ? m[1] : null;
  };
  /** The reading of picture subtitles (routes/subocr.ts), when wired; made below, once the line's parts exist. */
  let ocr: OcrMachine | null = null;

  /**
   * The gate and the request (V1): the ONE place that asks the engine to translate. Right before it the job list is read:
   * unread, or ANY translation waiting or running in it, and nothing is sent. The intent is saved first (rule 1: an intent
   * that cannot be saved is not acted on). True when the line moved (sent, or the source refused as an image).
   */
  const send = async (key: string, e: TranslationEntry, src: Source, item: Item): Promise<boolean> => {
    const listed = await allJobs();
    // A request whose job was seen is never sent again from here (it goes back into the line first: `verdictOf`).
    if (paused() || !listed || busyWith(listed).length) return false;
    const k = keyOf(src);
    const track = 'subtitlesId' in src;
    // How many downloads the title's history holds now: a Hebrew file found later is the translation's own only when
    // no download of it was added since (9.1 I13). Unread: not known, and nothing is then called "done" by a file.
    const dl = await downloadsOf(e.kind, e.id);
    const dlBefore = dl ? countByName(dl) : undefined;
    const cur = entryOf(key);
    if (paused() || !cur || cur.askedAt !== e.askedAt || isEnded(cur) || cur.phase === 'extracting' || (cur.phase === 'started' && cur.jobId != null)) return false;
    const sentAt = Date.now();
    // The same source sent again (never left, or answered and never listed) counts toward the three sends.
    const sends = (cur.phase === 'sending' || cur.phase === 'started') && cur.src === k ? (cur.sends ?? 1) + 1 : 1;
    const saved = write(key, (x) =>
      x && x.askedAt === e.askedAt
        ? { ...x, phase: 'sending', phaseAt: sentAt, src: k, track, sentAt, sends, dlBefore: x.dlBefore ?? dlBefore, heBefore: x.heBefore ?? item.subtitles.filter((s) => s.code2 === 'he' && !!s.path).map((s) => s.path!), sendError: undefined, sendErrorAt: undefined, jobsBefore: listed.map((j) => j.job_id), jobId: null, jobRun: undefined, seen: undefined, progress: undefined, goneAt: undefined, endSeenAt: undefined }
        : undefined,
    );
    if (!saved) return false;
    try {
      await stack.bazarr().patch('/subtitles', { action: 'translate', language: 'he', type: e.kind, id: e.id, forced: 'False', hi: 'False', ...(track ? { subtitles_id: src.subtitlesId } : { path: src.path }) }, 600_000);
    } catch (err) {
      const { HttpError } = await import('../engines/http.ts');
      if (err instanceof HttpError && err.status === 400) {
        // Refused at once (no job made): Bazarr answers 400 for a source it does not know ("Invalid source language
        // code"). It never "may have reached the engine": back to its turn, not counted as a send; the second is the end.
        const refused = (entryOf(key)?.refused ?? 0) + 1;
        app.log.info(`Subtitles: the subtitle engine refused the request to translate ${key} (${cutText(err.body, 150)})`);
        if (refused >= 2) {
          fail(key, 'translation_refused', `the subtitle engine refused the request: ${cutText(err.body, 200)}`);
          return true;
        }
        write(key, (x) => (x && x.askedAt === e.askedAt && x.sentAt === sentAt ? { ...x, phase: 'queued', phaseAt: Date.now(), refused, sends: 0, listAsk: undefined } : undefined));
        return true;
      }
      if (err instanceof HttpError && err.status === 415) {
        // Refused at once as an image: the next source, at once.
        write(key, (x) => (x && x.askedAt === e.askedAt && x.sentAt === sentAt ? { ...x, phase: 'queued', tried: [...(x.tried ?? []), k], failedAs: { image: true, unreadable: x.failedAs?.unreadable ?? [] } } : undefined));
        return true;
      }
      // It may or may not have reached the engine: the next turns decide from the list (V3), never a failure now, and it
      // is sent again only a minute after this error (an engine slow to take it in may list it late).
      write(key, (x) => (x && x.askedAt === e.askedAt && x.sentAt === sentAt ? { ...x, sendError: cutText(String(err), 200), sendErrorAt: Date.now() } : undefined));
      app.log.info(`Subtitles: the request to translate ${key} did not come back (${cutText(String(err), 200)}): the line looks again, and sends it again only a minute from now`);
      return false;
    }
    const answered = Date.now();
    write(key, (x) => (x && x.askedAt === e.askedAt && x.sentAt === sentAt && x.phase === 'sending' ? { ...x, phase: 'started', phaseAt: answered } : undefined));
    const after = await allJobs();
    const now = entryOf(key);
    const mine = after && now?.phase === 'started' && now.sentAt === sentAt ? jobOf(now, after, stemOf(item.path)) : null;
    if (mine && now) noteJob(key, now, mine);
    app.log.info(`Subtitles: translation of ${key} sent${mine ? ` (job ${mine.job_id}, ${mine.status})` : ' (its job not seen yet)'}`);
    return true;
  };

  /**
   * Every source failed as an image or as a track the engine cannot read. A track in a plain text format
   * (`TEXT_CODECS`) is then taken out of the video by CineHarbor itself, once per request, on its turn (the engine
   * free, the list read: V6); anything else is the end.
   */
  const finalFailure = async (key: string, e: TranslationEntry, item: Item): Promise<boolean> => {
    const failedAs = e.failedAs ?? { image: false, unreadable: [] };
    const end = finalCode(failedAs, e.enSearch);
    const codec = failedAs.unreadable.find((x) => !!x && !!TEXT_CODECS[x]);
    // Every English track a picture, and the sites had no English text: the pictures are read on the Mac (9.27), once per
    // request, and the translation goes on from the English file made. A reading that failed within the day is said, not
    // begun again by itself (the window's button begins one).
    if (ocr && end.message !== 'source_unreadable' && failedAs.image && item.path && e.ocrAt == null && picturesArePgs(e)) {
      const last = ocr.entryOf(key);
      if (last?.phase === 'failed' && Date.now() - (last.endedAt ?? 0) < 24 * 3_600_000) {
        fail(key, 'image_ocr_failed', `${last.reason ?? ''}${last.words ? `: ${last.words}` : ''}`);
        return true;
      }
      const o = ocr.ask({ kind: e.kind, id: e.id, title: e.title, page: e.page, by: 'translation' });
      if (o) {
        app.log.info(`Subtitles: the English subtitles inside the video of ${key} are pictures, and the sites had no English text: they are read on the Mac, and the translation goes on from them`);
        return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' ? { ...x, phase: 'reading', phaseAt: Date.now(), ocrAt: o.askedAt } : undefined));
      }
    }
    if (end.message !== 'source_unreadable' || !codec || !item.path || e.extracted) {
      fail(key, end.message, end.message.startsWith('image_') ? e.enSearch?.words : undefined, end.codec);
      return true;
    }
    const video = item.path;
    const folder = video.replace(/\/[^/]*$/, '');
    const there = opts.parts?.folderThere ? opts.parts.folderThere(folder) : null;
    if (there !== true) {
      fail(key, 'source_unreadable', there === false ? 'the disk of the title’s folder is not connected' : 'could not tell whether the disk of the title’s folder is connected', codec);
      return true;
    }
    // Its turn, like a request: nothing runs in the container while a translation is active, or when that cannot be told.
    const jobs = await allJobs();
    if (paused() || !jobs || busyWith(jobs).length) return false;
    if (!write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' ? { ...x, phase: 'extracting', phaseAt: Date.now(), extracted: true, extractRuns: (x.extractRuns ?? 0) + 1 } : undefined))) return false;
    const got = await extractEnglish(exec, video, (line) => app.log.info(line));
    // The file taken out of the film's own track: its times are the film's (never re-timed after a translation from it).
    if (got.ok) {
      try {
        noteOwnFile(store, keyOf({ path: got.file }), { how: 'extract', size: got.bytes, at: Date.now() });
      } catch {
        // Only the re-time's rule.
      }
    }
    // A file of that name next to the video is exactly what was missing, whoever put it there (a run cut between its last
    // step and this write, or the owner): it is the first source, as a file made here. Never written over.
    if (!got.ok && got.why !== 'file_there') {
      // Read again after the wait (rule 3): subtitles stopped meanwhile stopped the container; the record waits in the
      // line and the track is taken out again when they are back. The run is given back: a stop on purpose is no try.
      const cutByStop = () => {
        write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extracting' ? { ...x, phase: 'queued', phaseAt: Date.now(), extracted: false, extractRuns: Math.max(0, (x.extractRuns ?? 1) - 1) } : undefined));
        app.log.info(`Subtitles: taking the English track of ${key} out of the video was cut by a stop of subtitles: it is done again when they are back`);
        return true;
      };
      if (paused()) return cutByStop();
      // Did the container go away under the step? The engine is asked: one that does not answer right after has its
      // container gone (restarting, stopped), which no exit code tells (killed under ffmpeg, 137, is also a tool at its
      // limit). Then the pause once more: a stop on purpose that began during this read takes the paused way.
      // (No track, or one too small to be a subtitle, is what the steps found: nothing failed, nothing to ask.)
      const stepFailed = got.why === 'look_failed' || got.why === 'extract_failed';
      const answers = stepFailed ? (await allJobs()) !== null : true;
      if (paused()) return cutByStop();
      // The container did not run the step at all, or its engine did not answer right after (nothing stopped on
      // purpose): not a fact about the film. Back into the line; its next turn waits until the engine answers its job
      // list, and the third such run ends as a failed one.
      if ((got.notRun || !answers) && (entryOf(key)?.extractRuns ?? 1) < MAX_EXTRACT_RUNS) {
        write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extracting' ? { ...x, phase: 'queued', phaseAt: Date.now(), extracted: false } : undefined));
        app.log.info(`Subtitles: ${got.notRun ? 'the container did not run the step' : 'the subtitle engine did not answer right after the step'} that takes the English track of ${key} out of the video: it is done again at its next turn`);
        return false;
      }
      fail(key, 'source_unreadable', `${got.why}${got.detail ? `: ${got.detail}` : ''}`, codec);
      return true;
    }
    // The file is there: translated from at its turn, which is now (the oldest in the line, the engine free).
    write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'extracting' ? { ...x, phase: 'queued', made: true } : undefined));
    // The engine looks at the title's files again, so its own list shows the new file (it refuses a path it does not
    // list); Plex scans the folder (the English file is a subtitle it can show too).
    await engineRescan(key, e);
    if (opts.scanFolder) void opts.scanFolder(e.kind === 'movie' ? 'movie' : 'tv', folder).catch(() => {});
    return true;
  };

  /**
   * The engine looks at the title's files again (`scan-disk`: synchronous in the engine, 60 s at most), so its own list
   * shows a file written beside the film. Best effort: a failure is said in the log, and the wait for the listing goes on.
   */
  const engineRescan = async (key: string, e: TranslationEntry) => {
    const b = stack.bazarr();
    await (async () => {
      if (e.kind === 'movie') return b.patch('/movies', { radarrid: e.id, action: 'scan-disk' }, 60_000);
      const series = (await b.get<{ data: { sonarrSeriesId?: number }[] }>(queryOf(e.kind, e.id)).catch(() => null))?.data[0]?.sonarrSeriesId;
      if (series != null) return b.patch('/series', { seriesid: series, action: 'scan-disk' }, 60_000);
    })().catch((err) => app.log.info(`Subtitles: the subtitle engine was not asked to look at the files of ${key} again: ${err}`));
  };
  /** How long the line waits for the engine to list a file written beside the film, and how often it asks it to look. */
  const LIST_WAIT_MS = 3 * 60_000;
  const RESCAN_EVERY_MS = 30_000;
  /**
   * The next source is a file the engine does not list (9.1 I14): it is never sent so (the engine refuses it at once,
   * 30 November 2026). The engine is asked to look at the title's files again (at once, then every 30 s), and the
   * request waits at its turn; past three minutes it ends `source_not_listed`. True: the record moved.
   */
  const awaitListed = async (key: string, e: TranslationEntry): Promise<boolean> => {
    const now = Date.now();
    const la = e.listAsk;
    if (la && now - la.at > LIST_WAIT_MS) {
      fail(key, 'source_not_listed', `the subtitle engine did not list the English file beside the film within three minutes, after ${la.n} look(s) at the film's files`);
      return true;
    }
    if (la && now - la.last < RESCAN_EVERY_MS) return false;
    const next = { at: la?.at ?? now, last: now, n: (la?.n ?? 0) + 1 };
    if (!write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' ? { ...x, listAsk: next } : undefined))) return false;
    app.log.info(`Subtitles: the English file to translate ${key} from is not listed by the subtitle engine yet: it is asked to look at the film's files (${next.n})`);
    await engineRescan(key, e);
    return true;
  };

  /** The title's folder is tidied and scanned (the marks of a Hebrew file that is there, whatever the translation's end). */
  const scanOf = (kind: Kind, item: Item | null) => {
    if (item?.path && opts.scanFolder) void opts.scanFolder(kind === 'movie' ? 'movie' : 'tv', item.path.replace(/\/[^/]*$/, '')).catch(() => {});
  };
  /** A subtitle file's size, time and number of cues, read from the disk (10 s, 5 MB at most); null when it cannot be told. */
  const fileFacts = async (containerPath: string): Promise<{ size: number; mtimeMs: number; cues: number } | null> => {
    const host = opts.parts?.hostPath?.(containerPath);
    if (!host || opts.parts?.folderThere?.(containerPath.replace(/\/[^/]*$/, '')) !== true) return null;
    let timer: NodeJS.Timeout | undefined;
    const read = (async () => {
      const st = await fsp.stat(host);
      if (!st.isFile() || st.size > 5 * 1024 * 1024) return null;
      const text = (await fsp.readFile(host)).toString('utf8');
      return { size: st.size, mtimeMs: st.mtimeMs, cues: text.split(/\r\n|\r|\n/).filter((l) => l.includes('-->')).length };
    })().catch(() => null);
    return Promise.race([read, new Promise<null>((r) => (timer = setTimeout(() => r(null), 10_000)))]).finally(() => clearTimeout(timer));
  };
  /** The title's own Hebrew subtitle file as the engine lists it (not a forced one). */
  const hebrewOf = (item: Item | null) => item?.subtitles.find((x) => x.code2 === 'he' && !x.forced && !!x.path)?.path ?? null;
  /**
   * The record follows the file. A translation is about to be written "failed" (the engine's job failed, or was lost
   * three times): is a Hebrew file on the disk all the same, written since the request? An earlier try of this very
   * request may have made it (the engine went on with a job this line had counted lost). `whole`: it has as many cues
   * as the English file it was made from, give or take a twentieth (true also when there is no file to compare with:
   * a track inside the video); false: fewer. Null: no such file, or it cannot be told (then the failure stands as it is).
   */
  const writtenSince = async (e: TranslationEntry, item: Item | null): Promise<{ is: 'whole' | 'partial' | 'unchecked'; he: number; from: number | null } | null> => {
    const he = hebrewOf(item);
    const facts = he ? await fileFacts(he) : null;
    // (Two seconds of grace: a disk's clock is coarser than Core's.)
    if (!he || !facts || facts.size < MIN_SUB_BYTES || facts.mtimeMs < e.askedAt - 2_000) return null;
    // Whose file: one the engine downloaded since the request (its history has a new download of it) is not the
    // translation's. "Could not find out" (the history unread, no count from before) is not "ours" (rule 5).
    const now = await downloadsOf(e.kind, e.id);
    if (newDownloadOf(e, now, he)) return null;
    const known = !!now && e.dlBefore != null;
    const src = item ? sourcesOf(e, item).find((x) => keyOf(x) === e.src) : undefined;
    const from = src && 'path' in src ? ((await fileFacts(src.path))?.cues ?? null) : null;
    // Whole only by the count: a source whose cues cannot be counted (a track inside the video, another format) says nothing.
    if (!known || !from) return { is: 'unchecked', he: facts.cues, from: null };
    return { is: facts.cues >= from * 0.95 ? 'whole' : 'partial', he: facts.cues, from };
  };
  const baseOf = (p: string | null | undefined) => (p ?? '').replace(/^.*\//, '');
  /** The history (newest first) has a download of this file that was not there right before the request. */
  // By counts per file name, not by the rows' order: the engine's order of its history is not relied on.
  const newDownloadOf = (e: TranslationEntry, now: { subtitles_path?: string | null }[] | null, file: string) =>
    !!now && e.dlBefore != null && (countByName(now)[baseOf(file)] ?? 0) > (e.dlBefore[baseOf(file)] ?? 0);
  /** How many download rows name each file (by its name; a title's subtitle files are few: 50 names at most are kept). */
  const countByName = (rows: { subtitles_path?: string | null }[]) => {
    const out: Record<string, number> = {};
    for (const h of rows) {
      const b = baseOf(h.subtitles_path);
      if (b && (b in out || Object.keys(out).length < 50)) out[b] = (out[b] ?? 0) + 1;
    }
    return out;
  };
  const downloadedSince = async (e: TranslationEntry, item: Item) => {
    const he = hebrewOf(item);
    return !!he && newDownloadOf(e, await downloadsOf(e.kind, e.id), he);
  };
  /** The title's downloads in the engine's history (downloaded, by hand, upgraded, uploaded), newest first; null when it did not answer. */
  const downloadsOf = async (kind: Kind, id: number) => {
    const r = await stack.bazarr().get<{ data?: { action?: number; subtitles_path?: string | null }[] }>(kind === 'movie' ? `/movies/history?radarrid=${id}` : `/episodes/history?episodeid=${id}`).catch(() => null);
    return r && Array.isArray(r.data) ? r.data.filter((h) => [1, 2, 3, 4].includes(h?.action ?? 0)) : null;
  };
  /** A job this line counted lost may still be writing: its request is sent again only this long after it was counted lost. */
  const LOST_MAY_WRITE_MS = 10 * 60_000;
  const lostWaits = (e: TranslationEntry, now: number) => e.phase === 'queued' && (e.lost ?? 0) > 0 && e.lostAt != null && now - e.lostAt < LOST_MAY_WRITE_MS;

  /** The translation is there: written done, then Plex is asked to scan the folder. False when nothing was written. */
  const finish = (key: string, cur: TranslationEntry, item: Item | null) => {
    let wrote = false;
    // A translation made from an English FILE the engine listed owes a re-time of the new Hebrew file to the sound (a
    // track inside the video, or the file taken out of it, is in time with the video by nature).
    const madeKey = item?.path ? keyOf({ path: englishFileFor(item.path) }) : null;
    // Nor from a file CineHarbor made from the film itself (read from its pictures, or taken out of a track): its times
    // are the film's own, also when a later tap translates from it as a listed file (30 November 2026).
    const listedSize = item?.subtitles.find((s) => !!s.path && keyOf({ path: s.path }) === cur.src)?.file_size ?? null;
    const own = !!cur.src && isOwnFile(store, cur.src, listedSize);
    const owes = !cur.track && !!cur.src?.startsWith('file:') && !(cur.made && cur.src === madeKey) && !own;
    const at = Date.now();
    // A translation from a file made from the film itself: its Hebrew file is ours too (a reading made again may replace
    // it). Only the very file this translation wrote is recorded, with its hash (review R: the first Hebrew listed could
    // be a site's): the engine's own path for it when that is new since the request, else the one new Hebrew path; when
    // that cannot be told, nothing.
    if ((own || (cur.made && cur.src === madeKey)) && item?.path && cur.heBefore) {
      const before = new Set(cur.heBefore);
      const fresh = item.subtitles.filter((s) => s.code2 === 'he' && !!s.path && !before.has(s.path) && typeof s.file_size === 'number');
      const expected = `${item.path.replace(/\.[^./]*$/, '')}.he.srt`;
      const mine = fresh.find((s) => s.path === expected) ?? (fresh.length === 1 ? fresh[0] : null);
      if (mine?.path) {
        const p = mine.path;
        void hashInEngine(p)
          .then((sha1) => {
            if (sha1) noteOwnFile(store, keyOf({ path: p }), { how: 'translation', size: mine.file_size!, sha1, at: Date.now() });
          })
          .catch((err) => app.log.info(`Subtitles: the Hebrew file made for ${key} was not recorded as ours: ${err}`));
      }
    }
    const ok = write(key, (x) => (x && x.askedAt === cur.askedAt && !isEnded(x) ? ((wrote = true), { ...x, phase: 'done', phaseAt: at, endedAt: at, seen: undefined, ...(owes ? { retime: { state: 'owed' as const, owedAt: at } } : {}) }) : undefined));
    if (!ok || !wrote) return false;
    // The Hebrew file was replaced: its timing record starts anew.
    timing.forget(cur.kind, cur.id, (t) => t.lang === 'he');
    app.log.info(`Subtitles: the translation of ${key} is done`);
    // A new subtitle file shows in Plex only after a scan of its folder: asked by the line itself, so it also comes
    // after a restart of CineHarbor and for a translation that ended days later (best effort). The engine is done with
    // the file, so its marks are written at once, before Plex is asked: never a minute later, after Plex showed it bare.
    if (item?.path && opts.scanFolder) void opts.scanFolder(cur.kind === 'movie' ? 'movie' : 'tv', item.path.replace(/\/[^/]*$/, ''), true).catch(() => {});
    return true;
  };

  /** Its turn: the oldest record that waits, the engine free. The item is read again (a Hebrew file may have come). */
  const take = async (key: string, e: TranslationEntry): Promise<boolean> => {
    const item = await readItem(e.kind, e.id);
    const cur = entryOf(key);
    if (!item || paused() || !cur || cur.askedAt !== e.askedAt || cur.phase !== 'queued') return false;
    // A translation empties the Hebrew file at its start: never over a full one (a download by hand meanwhile). One that
    // went back into the line after the engine lost its job finds the file that job wrote: the translation it asked for.
    if (fullHebrew(item.subtitles)) {
      // (Not when the engine's history shows that file downloaded since the request: then it is not the lost job's.)
      if ((cur.lost ?? 0) > 0 && !(await downloadedSince(cur, item))) {
        const again = entryOf(key);
        if (!again || again.askedAt !== cur.askedAt || again.phase !== 'queued' || paused()) return false;
        return finish(key, again, item);
      }
      fail(key, 'hebrew_present');
      return true;
    }
    // A request whose job was counted lost is not sent a second time for ten minutes: the engine may be working on it
    // all the same, and two translations at once write one file (17 November 2026). By the record's own time, not by
    // the file the job emptied: the engine may not list that file.
    if (lostWaits(cur, Date.now())) return false;
    const untried = sourcesOf(cur, item).filter((s) => !(cur.tried ?? []).includes(keyOf(s)));
    const src = untried[0];
    // The next source is a track inside the video: what the English tracks are is looked at first, once per request.
    if (src && 'subtitlesId' in src && !cur.tracks && item.path) return lookTracks(key, cur, item.path);
    // Every English track a picture (looked at): none of them is sent, each would only fail.
    const t = cur.tracks && 'image' in cur.tracks ? cur.tracks : null;
    const pictures = untried.filter((s) => 'subtitlesId' in s);
    if (t && t.image > 0 && t.text === 0 && t.other === 0 && pictures.length) {
      const keys = pictures.map(keyOf);
      app.log.info(`Subtitles: the ${t.image} English track(s) inside the video of ${key} are pictures, not text (${t.codecs.join(', ')}): none is sent to the subtitle engine`);
      return write(key, (x) => (x && x.askedAt === cur.askedAt && x.phase === 'queued' ? { ...x, tried: [...(x.tried ?? []), ...keys], failedAs: { image: true, unreadable: x.failedAs?.unreadable ?? [] } } : undefined));
    }
    // No English text left to translate from, its tracks pictures: the sites are searched for an English text subtitle
    // first (once per request), before another language's file or the end.
    const englishLeft = untried.some((s) => 'subtitlesId' in s || isEnglishFile(item, s.path));
    // An English subtitle was just downloaded from a site, and the engine does not list it yet: it is looked for on the
    // disk, and waited for a little, before anything else (never the end "pictures" 18 ms after the download).
    if (!englishLeft && cur.enSearch?.state === 'got' && !cur.fetched && item.path && Date.now() - (cur.enSearch.gotAt ?? cur.enSearch.at) < FETCHED_WAIT_MS) return awaitDownloaded(key, cur, item.path);
    const fa = cur.failedAs;
    if (!englishLeft && fa?.image && !fa.unreadable.length && (!cur.enSearch || cur.enSearch.state === 'out')) return searchEnglish(key, cur, item);
    if (!src) return finalFailure(key, cur, item);
    // A file the engine does not list yet (the one the reading made, taken out of the video, or downloaded): waited for.
    if ('path' in src && !item.subtitles.some((s) => s.path === src.path)) return awaitListed(key, cur);
    return send(key, cur, src, item);
  };
  /** The English picture tracks are Blu-ray ones (PGS), or what they are could not be looked at (the reading looks itself). */
  const picturesArePgs = (e: TranslationEntry) => {
    const t = e.tracks && 'image' in e.tracks ? e.tracks : null;
    return !t || t.codecs.some((c) => c === 'hdmv_pgs_subtitle' || c === 'pgssub');
  };
  /**
   * A request waiting for the reading of its pictures (`reading`), set by the reading's own record: its English file made
   * and handed over (back into the line, from that file), or the reading failed or lost (the request's end, with why).
   */
  const settleReading = (key: string, e: TranslationEntry) => {
    const o = ocr?.entryOf(key) ?? null;
    if (o && o.askedAt === e.ocrAt && !ocrEnded(o)) return;
    if (o && o.askedAt === e.ocrAt && o.phase === 'handed') {
      fromReading(key, e, o);
      return;
    }
    // Stopped by the owner: the request ends as stopped, never as a failure of the reading.
    if (o && o.askedAt === e.ocrAt && o.reason === 'stopped') return fail(key, 'ocr_stopped');
    fail(key, 'image_ocr_failed', o && o.askedAt === e.ocrAt ? `${o.reason ?? ''}${o.words ? `: ${o.words}` : ''}` : 'the reading of the pictures was lost');
  };
  /**
   * Back into the line, translating from the English file the reading made (it is the request's first source). A reading
   * whose file could not be written beside the film (a file of that name is there, `notBeside`): back into the line with
   * its own sources only, and it ends as they do (it is not read again: `ocrAt` stays).
   */
  const fromReading = (key: string, e: TranslationEntry, o: OcrEntry) => {
    const at = Date.now();
    // A Hebrew reading (9.27 K20) wrote no English file: the request goes on with its own sources.
    const made = o.notBeside || o.lang === 'he' ? {} : { made: true, extracted: true };
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'reading' ? { ...x, phase: 'queued', phaseAt: at, waitFrom: at, ...made, fromOcr: o.askedAt } : undefined));
  };
  /**
   * The reading made its English file: the translation is asked. A request that waits for it goes back into the line; with
   * none, a new one is made (the owner asked for Hebrew), unless there is no key, a full Hebrew file, or another
   * translation of the title in the line. Once per reading (`fromOcr`), also when a restart came between.
   */
  const handOver = async (o: OcrEntry): Promise<HandOver> => {
    if (paused()) return 'not_now';
    const key = `${o.kind}:${o.id}`;
    const cur = entryOf(key);
    if (cur?.fromOcr === o.askedAt) return o.notBeside ? 'file_there' : 'asked';
    if (cur && !isEnded(cur)) {
      if (cur.phase !== 'reading') return o.notBeside ? 'file_there' : 'in_line';
      fromReading(key, cur, o);
      void kick();
      return o.notBeside ? 'file_there' : 'asked';
    }
    // Not written beside the film: nothing to translate from (the read file is kept to download).
    if (o.notBeside) return 'file_there';
    if (!secrets.get().geminiApiKey) return 'no_key';
    const item = await readItem(o.kind, o.id);
    if (!item) return 'not_now';
    if (fullHebrew(item.subtitles)) {
      // The Hebrew a translation of ours made from our English file, still as it was written (its size): a reading made
      // again replaces it, through the engine (its records follow). Any other Hebrew file is never touched.
      // Only the exact file our translation wrote, whose content (SHA-1, read in the engine's container) is still the one
      // recorded. No record, or another content: kept (review R).
      let he: (typeof item.subtitles)[number] | null = null;
      for (const s of item.subtitles) {
        if (s.code2 !== 'he' || !s.path) continue;
        const rec = ownFileOf(store, keyOf({ path: s.path }));
        if (rec?.how !== 'translation' || !rec.sha1) continue;
        const now = await hashInEngine(s.path).catch(() => null);
        if (now && now === rec.sha1) he = s;
      }
      if (!he?.path) return o.again ? 'hebrew_kept' : 'hebrew_present';
      const rest = item.subtitles.filter((s) => s !== he);
      if (fullHebrew(rest)) return o.again ? 'hebrew_kept' : 'hebrew_present';
      try {
        const b = stack.bazarr();
        const common = { language: 'he', forced: 'False', hi: 'False', path: he.path };
        if (o.kind === 'movie') await b.del('/movies/subtitles', { radarrid: o.id, ...common });
        else await b.del('/episodes/subtitles', { seriesid: (item as { sonarrSeriesId?: number }).sonarrSeriesId ?? 0, episodeid: o.id, ...common });
      } catch (err) {
        app.log.info(`Subtitles: the Hebrew made before from the English read for ${key} could not be deleted: ${err}`);
        return 'not_now';
      }
      app.log.info(`Subtitles: the Hebrew made before from the English read for ${key} was deleted: it is translated again from the new reading`);
      timing.forget(o.kind, o.id, (t) => t.lang === 'he');
    }
    // Read again after the wait (rule 3).
    const again = entryOf(key);
    if (again && !isEnded(again)) return again.fromOcr === o.askedAt ? 'asked' : 'in_line';
    const now = Date.now();
    record(key, () => ({ kind: o.kind, id: o.id, title: o.title, page: o.page, askedAt: now, phase: 'queued', phaseAt: now, made: true, extracted: true, fromOcr: o.askedAt }));
    void kick();
    return 'asked';
  };

  /** How long the line waits for an English subtitle downloaded from a site to show (on the disk, or in the engine's list). */
  const FETCHED_WAIT_MS = 2 * 60_000;
  /**
   * The English subtitle downloaded from a site, looked for beside the film under the engine's name for it (read-only,
   * in the engine's container, only while the film's disk is known to be there). There: the request's first source
   * (`fetched`); a retime to the sound is owed after it, as after any file from a site. Not there, or not known: the
   * turn waits (the next one looks again, and the engine's list may show it by then). True: the record moved.
   */
  const awaitDownloaded = async (key: string, e: TranslationEntry, video: string): Promise<boolean> => {
    const folder = video.replace(/\/[^/]*$/, '');
    const there = opts.parts?.folderThere ? opts.parts.folderThere(folder) === true : false;
    const target = englishFileFor(video);
    const onDisk = there ? (await exec(['sh', '-c', '[ -e "$1" ] && echo there || echo none', 'sh', target], 30_000).catch(() => 'none')).trim() === 'there' : false;
    if (!onDisk) return false;
    app.log.info(`Subtitles: the English subtitle downloaded for ${key} is beside the film (the engine does not list it yet): it is translated from`);
    // Read again after the wait (rule 3).
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' && x.enSearch?.state === 'got' ? { ...x, fetched: true } : undefined));
  };

  /** A subtitle file the engine lists as English (or the one taken out of the video, named `<video>.en.srt`). */
  const isEnglishFile = (item: Item, path: string) => (item.path && path === englishFileFor(item.path)) || item.subtitles.some((x) => x.path === path && x.code2 === 'en');

  /**
   * What the English tracks inside the video are, before the first of them is sent (`tracks`): read-only, in the engine's
   * container, only while the title's disk is known to be there. Not known (no answer, or the disk cannot be told): the
   * engine's own answer to each track tells, as before. True: the record moved (its next turn decides at once).
   */
  const lookTracks = async (key: string, e: TranslationEntry, video: string): Promise<boolean> => {
    const there = opts.parts?.folderThere ? opts.parts.folderThere(video.replace(/\/[^/]*$/, '')) : null;
    const got = there === true ? await lookEnglishTracks(exec, video) : null;
    const at = Date.now();
    const tracks: NonNullable<TranslationEntry['tracks']> = got ? { at, ...got } : { at, failed: true };
    if (got) app.log.info(`Subtitles: the English tracks inside the video of ${key}: ${got.image} picture(s), ${got.text} text, ${got.other} other (${got.codecs.join(', ') || 'none'})`);
    // Read again after the wait (rule 3).
    return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' && !x.tracks ? { ...x, tracks } : undefined));
  };

  /** A search of the sites cut by a restart is begun again at most this many times in all. */
  const MAX_EN_SEARCHES = 2;
  /**
   * Every English track inside the video is a picture: the subtitle sites are searched for an English TEXT subtitle (the
   * engine's own search of this title, as "Search all providers" does: it asks only the sites that do not rest, so a
   * site whose day is used up is not asked), and the best plain one is downloaded; the next turn translates from it.
   * Once per request (one search, one download at most out of the sites' daily limits); the intent is saved first, so a
   * search cut by a restart is begun again once, and a second cut is its end.
   */
  const searchEnglish = async (key: string, e: TranslationEntry, item: Item): Promise<boolean> => {
    const tries = (e.enSearch?.tries ?? 0) + 1;
    const end = (state: 'got' | 'none' | 'resting' | 'failed', more: { provider?: string; found?: number; words?: string } = {}) => {
      write(key, (x) => (x && x.askedAt === e.askedAt && x.enSearch?.state === 'out' ? { ...x, enSearch: { ...x.enSearch, state, ...more, words: more.words ? cutText(more.words, 200) : undefined, ...(state === 'got' ? { gotAt: Date.now() } : {}) } } : undefined));
      app.log.info(`Subtitles: English searched on the sites for ${key}: ${state === 'got' ? `downloaded from ${more.provider}` : state === 'none' ? `none found (${more.found ?? 0} result(s) in other languages)` : state === 'resting' ? 'every site rests' : `failed (${more.words ?? ''})`}`);
      return true;
    };
    if (e.enSearch?.state === 'out' && tries > MAX_EN_SEARCHES) {
      // Begun twice and cut both times (a restart in the middle): not a third time.
      return write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' && x.enSearch?.state === 'out' ? { ...x, enSearch: { ...x.enSearch, state: 'failed', words: 'the search was cut twice by a restart of CineHarbor' } } : undefined));
    }
    const at = Date.now();
    if (!write(key, (x) => (x && x.askedAt === e.askedAt && x.phase === 'queued' ? { ...x, enSearch: { state: 'out', at, tries } } : undefined))) return false;
    app.log.info(`Subtitles: every English track inside the video of ${key} is a picture: the subtitle sites are searched for an English text subtitle`);
    const still = () => {
      const x = entryOf(key);
      return !!x && x.askedAt === e.askedAt && x.phase === 'queued' && x.enSearch?.state === 'out' && x.enSearch.at === at;
    };
    let results: SubtitleResult[];
    try {
      results = (await searchProviders(e.kind === 'movie' ? `/providers/movies?radarrid=${e.id}` : `/providers/episodes?episodeid=${e.id}`)).data ?? [];
    } catch (err) {
      if (!still()) return true;
      const code = (err as Error).message;
      return code === 'all_resting' ? end('resting') : end('failed', { words: code === 'search_timeout' ? 'the sites did not answer within 80 seconds' : `the search: ${cutText(String(err), 150)}` });
    }
    // Read again after the wait (rule 3); subtitles stopped meanwhile: back to its turn, the search not counted.
    if (!still()) return true;
    if (paused()) return write(key, (x) => (x && x.askedAt === e.askedAt && x.enSearch?.state === 'out' && x.enSearch.at === at ? { ...x, enSearch: undefined } : undefined));
    const english = results
      .map(view)
      .filter((r) => /^(en|eng|english)\b/i.test(r.language ?? '') && !r.forced)
      // A plain one before one for the hard of hearing (its sound notes would be translated too), then by score.
      .sort((a, b) => Number(a.hi) - Number(b.hi) || b.score - a.score);
    const pick = english[0];
    if (!pick) return end('none', { found: results.length });
    const series = e.kind === 'episode' ? (item as { sonarrSeriesId?: number }).sonarrSeriesId : undefined;
    // An episode is downloaded by its series too; not known, nothing is downloaded (never a guessed series).
    if (e.kind === 'episode' && series == null) return end('failed', { words: 'the series of the episode is not known to the subtitle engine' });
    try {
      const b = stack.bazarr();
      await whileDownloading(e.kind, e.id, 'en', () =>
        e.kind === 'movie'
          ? b.post('/providers/movies', { radarrid: e.id, provider: pick.provider, subtitle: pick.subtitle, hi: pick.hi, forced: pick.forced, original_format: pick.originalFormat }, 180_000)
          : b.post('/providers/episodes', { seriesid: series as number, episodeid: e.id, provider: pick.provider, subtitle: pick.subtitle, hi: pick.hi, forced: pick.forced, original_format: pick.originalFormat }, 180_000),
      );
    } catch (err) {
      if (!still()) return true;
      return end('failed', { words: `the download from ${pick.provider}: ${cutText(String(err), 150)}` });
    }
    if (!still()) return true;
    timing.forget(e.kind, e.id, (t) => t.lang === 'en');
    scanOf(e.kind, item);
    return end('got', { provider: cutText(pick.provider, 40) });
  };

  /**
   * One step of the line, under its single flight (rule 4): read the list (unread: nothing); a request out with the
   * engine is followed or ended (V3); with nothing out and the engine free, the oldest waiting one is sent. True when
   * something moved (the next step may move more: a track that failed in a second, the next source).
   */
  const step = async (): Promise<boolean> => {
    // Requests waiting for a reading of their pictures are set by its record (no engine is asked for it).
    for (const [key, e] of liveEntries()) if (e.phase === 'reading') settleReading(key, e);
    const live = liveEntries().filter(([, e]) => e.phase !== 'reading');
    if (!live.length) return false;
    const now = Date.now();
    if (paused()) {
      // Nothing is asked of the engine while subtitles are stopped on purpose (I5); time in the line does not count.
      for (const [key, e] of live) if (e.phase === 'queued' && now - (e.waitFrom ?? e.phaseAt) > 60_000) write(key, (x) => (x?.phase === 'queued' ? { ...x, waitFrom: now } : undefined));
      return false;
    }
    for (const [key, e] of live) if (e.phase === 'queued' && now - (e.waitFrom ?? e.phaseAt) > QUEUED_MS) fail(key, 'queued_too_long');
    const jobs = await allJobs();
    if (!jobs || paused()) return false;
    // Read again after the wait (rule 3).
    const line = liveEntries();
    const out = line.find(([, e]) => isOut(e));
    if (out) {
      const [key, e] = out;
      // Taking the track out of the video happens inside a step: one found here was cut by a restart. Its turn again.
      if (e.phase === 'extracting') return write(key, (x) => (x?.phase === 'extracting' && x.askedAt === e.askedAt ? { ...x, phase: 'queued', extracted: false } : undefined));
      const item = await readItem(e.kind, e.id);
      const cur = entryOf(key);
      if (!cur || cur.askedAt !== e.askedAt || cur.phase !== e.phase || cur.phaseAt !== e.phaseAt || paused()) return true;
      const v = verdictOf(cur, jobs, item, Date.now());
      switch (v.act) {
        case 'follow':
          noteJob(key, cur, v.job);
          return false;
        case 'done': {
          // A Hebrew file is listed. Not this request's when the engine's history shows it downloaded since the request
          // (a download from a site while the translation was out): then a Hebrew subtitle is simply there (9.1 I13).
          if (item && (await downloadedSince(cur, item))) {
            const again = entryOf(key);
            if (!again || again.askedAt !== cur.askedAt || again.phase !== cur.phase || again.phaseAt !== cur.phaseAt || paused()) return true;
            fail(key, 'hebrew_present');
            scanOf(cur.kind, item);
            return true;
          }
          return finish(key, cur, item);
        }
        case 'mark':
          // Written, then looked at again at a later turn (20 s for a job missing, a minute for a Hebrew file to show).
          write(key, (x) => (x && x.askedAt === cur.askedAt && x.phase === cur.phase && x.phaseAt === cur.phaseAt ? { ...x, [v.what]: Date.now(), ...(v.what === 'endSeenAt' ? { goneAt: undefined } : {}) } : undefined));
          return false;
        case 'requeue': {
          const lost = (cur.lost ?? 0) + 1;
          const t = Date.now();
          // The engine plainly started again: its list is empty, or another job is under the job's own number, or its
          // numbers are below those it listed before the request (it numbers from 1 after every start). The job died
          // with it, and the request's next turn sends it. Otherwise (the jobs listed before are still there) the job
          // may be working all the same, unseen, and the request waits ten minutes before it is sent a second time.
          const before = Math.max(0, ...(cur.jobsBefore ?? []));
          const restarted = !jobs.length || jobs.some((j) => j.job_id === cur.jobId) || (before > 0 && Math.max(...jobs.map((j) => j.job_id)) < before);
          // A FAILED job under its number, in words not taken as this title's: counted, so State now can call out a
          // translation put back again and again while its jobs end failed (the line must read such an end, not retry it).
          const failedUnder = jobs.some((j) => j.job_id === cur.jobId && j.status === 'failed') ? (cur.failedUnder ?? 0) + 1 : cur.failedUnder;
          const ok = write(key, (x) =>
            x && x.askedAt === cur.askedAt && x.phase === 'started' && x.phaseAt === cur.phaseAt
              ? { ...x, phase: 'queued', phaseAt: t, waitFrom: t, lost, failedUnder, lostAt: restarted ? undefined : t, jobId: null, jobRun: undefined, seen: undefined, progress: undefined, sends: undefined, sendError: undefined, sendErrorAt: undefined, sentAt: undefined, jobsBefore: undefined, goneAt: undefined, endSeenAt: undefined }
              : undefined,
          );
          if (ok)
            app.log.info(
              failedUnder !== cur.failedUnder
                ? `Subtitles: the subtitle engine shows a job that ended with an error under the number of the translation of ${key}, in words that are not this title's: counted as lost (stopped or restarted), back in the line (${lost})`
                : `Subtitles: the subtitle engine lost the translation of ${key} (stopped or restarted): back in the line (${lost})`,
            );
          return ok;
        }
        case 'fail': {
          // Before "failed" is written: is a Hebrew file there all the same, written since the request (9.1 I13)?
          const made = ['failed_reason', 'translation_cut'].includes(v.reason) ? await writtenSince(cur, item) : null;
          const now2 = entryOf(key);
          if (!now2 || now2.askedAt !== cur.askedAt || now2.phase !== cur.phase || now2.phaseAt !== cur.phaseAt || paused()) return true;
          if (made?.is === 'whole') {
            app.log.info(`Subtitles: a try of the translation of ${key} failed, and its Hebrew file is on the disk, written since the request and whole (${made.he} cues${made.from != null ? ` of ${made.from}` : ''}): an earlier try made it`);
            return finish(key, cur, item);
          }
          if (made?.is === 'partial') fail(key, 'translation_partial', `${made.he}/${made.from}`);
          // A Hebrew file was written since the request, and it could not be compared with the English one, or it
          // could not be told whose it is: said as that, with the engine's own words kept for "Details".
          else if (made) fail(key, 'translation_unchecked', v.words);
          else fail(key, v.reason, v.words);
          // Whatever the end: a Hebrew file that is there is tidied and shown to Plex (a partial one, an older one).
          if (made) timing.forget(cur.kind, cur.id, (t) => t.lang === 'he');
          scanOf(cur.kind, item);
          return true;
        }
        case 'next': {
          // Its source cannot be used: the next one, at its turn (it is the oldest in the line, so at once).
          const k = cur.src ?? '';
          const was = cur.failedAs ?? { image: false, unreadable: [] };
          const failedAs = v.how === 'image' ? { ...was, image: true } : { ...was, unreadable: [...was.unreadable, v.how.codec] };
          // Said as what it is: the engine's job ENDED failed on this source (never "lost", never sent again).
          app.log.info(`Subtitles: the subtitle engine could not use ${k || 'the source'} of ${key} (${v.how === 'image' ? 'a picture, not text' : `a format it cannot read${v.how.codec ? `: ${v.how.codec}` : ''}`}): the next source`);
          return write(key, (x) => (x && x.askedAt === cur.askedAt && x.phaseAt === cur.phaseAt ? { ...x, phase: 'queued', phaseAt: Date.now(), tried: [...(x.tried ?? []), k], failedAs, jobId: null, jobRun: undefined, seen: undefined, progress: undefined } : undefined));
        }
        case 'resend': {
          const src = item && sourcesOf(cur, item).find((s) => keyOf(s) === cur.src);
          if (!item) return false;
          // The source is no longer listed: the next one.
          if (!src) return write(key, (x) => (x && x.askedAt === cur.askedAt ? { ...x, phase: 'queued', tried: [...(x.tried ?? []), cur.src ?? ''] } : undefined));
          return send(key, cur, src, item);
        }
        default:
          return false;
      }
    }
    const busy = busyWith(jobs);
    if (busy.length) {
      // Only a translation that names a file can be a waiting item's own (followed, never a second one on the file).
      if (!busy.some((j) => text(j).includes('/'))) return false;
      for (const [key, e] of line.filter(([, x]) => x.phase === 'queued')) {
        const item = await readItem(e.kind, e.id);
        const cur = entryOf(key);
        const v = item && cur?.phase === 'queued' && cur.askedAt === e.askedAt ? verdictOf(cur, jobs, item, Date.now()) : null;
        if (v?.act === 'follow' && cur) noteJob(key, cur, v.job);
      }
      return false;
    }
    // The oldest that waits. One that waits out its ten minutes after a lost job holds nobody back: it is only looked at
    // (the file its job may have written all the same), and the next one's turn comes. The gate above was open.
    for (const [key, e] of line.filter(([, x]) => x.phase === 'queued')) {
      if (!lostWaits(e, Date.now())) return take(key, e);
      if (await take(key, e)) return true;
    }
    return false;
  };

  /** A re-time owed after a translation is dropped when it could not be asked within this long. */
  const DUTY_MS = 24 * 3_600_000;
  const owedDuties = () => Object.entries(readTranslations(store)).filter(([, e]) => e.retime?.state === 'owed');
  /** The duties as stored: an ended record is hidden from the line after a day (KEEP_ENDED_MS), but stays stored until the next write. */
  const storedOwed = () => {
    const all = store.get<TranslationRecord>(TRANSLATIONS_KEY) ?? {};
    return Object.entries(all).filter(([, e]) => !!e && typeof e === 'object' && e.retime?.state === 'owed');
  };
  /**
   * A duty that could not be asked within a day is dropped on the stored record itself (also while subtitles are
   * stopped): the record is hidden from the line at the same moment, so a duty dropped only through it would stay
   * "owed" in the store for ever. One read-change-write, nothing awaited in the middle.
   */
  const dropOldDuties = (now: number) => {
    if (!storedOwed().some(([, e]) => now - e.retime!.owedAt > DUTY_MS)) return;
    try {
      const all = store.get<TranslationRecord>(TRANSLATIONS_KEY) ?? {};
      for (const [key, e] of Object.entries(all))
        if (e && typeof e === 'object' && e.retime?.state === 'owed' && now - e.retime.owedAt > DUTY_MS) {
          all[key] = { ...e, retime: { ...e.retime, state: 'dropped', at: now } };
          app.log.info(`Subtitles timing: the re-time owed after the translation of ${key} could not be asked within a day: dropped`);
        }
      store.set(TRANSLATIONS_KEY, all);
    } catch (err) {
      app.log.warn(`Subtitles timing: the owed re-times could not be dropped: ${err}`);
    }
  };
  /**
   * The re-times owed after translations, one at a time, by the line's timer: when subtitles run, nobody watches, no
   * translation is out or active in the engine, and no other re-time is out. Through the timing machine (its total and undo).
   */
  const duty = async () => {
    dropOldDuties(Date.now());
    await timing.follow();
    // A duty out whose re-time is no longer out (its end written while this record was not, or its record cleared): its end.
    for (const [key, e] of Object.entries(readTranslations(store))) {
      const t = e.retime?.state === 'out' && e.retime.file ? timing.entries()[e.retime.file] : undefined;
      if (e.retime?.state === 'out' && !t?.act)
        // Its record cleared (or last written by another act): Core no longer follows it, so it was given up (U11).
        write(key, (x) => (x?.retime?.state === 'out' && x.retime.file === e.retime!.file ? { ...x, retime: { ...x.retime, state: 'done', end: t?.last?.by === 'auto' ? t.last.what : 'gaveUp', ms: t?.last?.by === 'auto' ? (t.last.ms ?? null) : null, at: Date.now() } } : undefined));
    }
    const owed = owedDuties();
    if (!owed.length || paused()) return;
    const next = owedDuties()[0];
    if (!next || timing.retimeOut() || liveEntries().some(([, x]) => isOut(x)) || opts.parts?.watching?.() !== false) return;
    const jobs = await allJobs();
    if (!jobs || busyWith(jobs).length || paused()) return;
    // The duties in their order, five titles read at most a turn: one whose Hebrew file is gone, or that the engine did
    // not answer about, holds nobody back. The first with a Hebrew file is asked, and the turn ends (one at a time).
    for (const [key, e] of owed.slice(0, 5)) {
      const item = await readItem(e.kind, e.id);
      // No answer tells nothing (the file may well be there): it stays owed.
      if (!item) continue;
      const he = item.subtitles.find((s) => s.code2 === 'he' && !s.forced && isSrt(s.path));
      if (!he?.path) {
        // Read, and no Hebrew file is listed (deleted, or the title left the engine): nothing is left to re-time.
        write(key, (x) => (x?.retime?.state === 'owed' && x.askedAt === e.askedAt ? { ...x, retime: { ...x.retime, state: 'done', end: 'gone', ms: null, at: Date.now() } } : undefined));
        continue;
      }
      const cur = entryOf(key);
      if (cur?.retime?.state !== 'owed' || cur.askedAt !== e.askedAt) return;
      const file = fileKey(he.path);
      // Written before it is asked: the machine's own record holds the intent, this says which file the duty became.
      if (!write(key, (x) => (x?.retime?.state === 'owed' && x.askedAt === e.askedAt ? { ...x, retime: { ...x.retime, state: 'out', file } } : undefined))) return;
      const why = await timing.retimeAuto(e.kind, e.id, he.path);
      // Not asked (a refusal of the engine ended it already; anything else waits for its next turn).
      if (why) write(key, (x) => (x?.retime?.state === 'out' && x.retime.file === file && !timing.entries()[file]?.act ? { ...x, retime: { ...x.retime, state: 'owed', file: undefined } } : undefined));
      return;
    }
  };

  /** The line runs one step after another while they move, one run at a time; a call while one runs makes one more run after it. */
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
        for (let i = 0; i < 12 && (await step()); i++);
        await duty();
      } while (again);
    })()
      .catch((err) => app.log.warn(`Subtitles: a turn of the translations' line failed: ${err}`))
      .finally(() => {
        running = null;
        try {
          arm();
        } catch {
          // The record could not be read: the next look or request tries again.
        }
        if (again) void kick();
      });
    running = run;
    return run;
  };
  /**
   * Its own timer, every 15 s while any record has not ended (also one the engine runs: the line moves with nobody
   * looking, after a copy of days or an engine restart at night); nothing ticks for an empty line.
   */
  let timer: ReturnType<typeof setInterval> | null = null;
  const arm = () => {
    // A duty owed as stored (also one hidden from the line after a day): the timer runs until it is asked or dropped.
    const waits = liveEntries().length > 0 || storedOwed().length > 0 || !!timing.retimeOut() || Object.values(readTranslations(store)).some((e) => e.retime?.state === 'out');
    if (waits && !timer) {
      timer = setInterval(() => void kick(), 15_000);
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

  /**
   * When each running job's progress last moved: a job that has not moved for 10 minutes is stuck. The
   * clock starts again when the status changes too: time spent waiting in Bazarr's queue is not time
   * running without progress; and when the name changes (a restarted Bazarr reuses the job numbers).
   */
  const moved = new Map<number, { value: number; status: string; name: string; at: number }>();
  const stuck = (j: Job) => {
    const v = j.progress_value ?? 0;
    const m = moved.get(j.job_id);
    const same = !!m && m.value === v && m.status === j.status && m.name === j.job_name;
    if (!same) moved.set(j.job_id, { value: v, status: j.status, name: j.job_name, at: Date.now() });
    return j.status === 'running' && same && Date.now() - m!.at > 10 * 60_000;
  };

  type JobView = { status: string; progress: number; max: number; message: string; stuck: boolean; codec?: string | null; words?: string; jobId?: number; place?: number };
  const startingView = (extracting = false): JobView => ({ status: 'starting', progress: 0, max: 0, message: extracting ? 'extracting' : '', stuck: false });
  const failedView = (reason: string, codec?: string | null, words?: string): JobView => ({ status: 'failed', progress: 0, max: 0, message: reason, codec: codec ?? null, words, stuck: false });
  /** A job as the engine says it. */
  const jobView = (j: Job): JobView => ({ status: j.status, progress: j.progress_value ?? 0, max: j.progress_max ?? 0, message: [j.job_name, j.progress_message].filter(Boolean).join(' — '), stuck: stuck(j), jobId: j.job_id });
  /** The records ahead of a queued one in the line: before it in the line's order, or out with the engine. */
  const aheadOf = (key: string) => {
    const line = liveEntries();
    const at = line.findIndex(([k]) => k === key);
    return line.filter(([k, x], i) => k !== key && (i < at || isOut(x))).length;
  };
  /**
   * Waiting in the line: how many translations are ahead (those of the line, or another title's in the engine), and
   * `stuck` when a translation ahead of it in the engine has not moved for ten minutes (the engine can be restarted).
   */
  const queuedView = (key: string, e: TranslationEntry, strangerBusy: boolean, stuckAhead = false): JobView => {
    const out = liveEntries().some(([, x]) => isOut(x));
    return { status: 'queued', progress: 0, max: 0, message: '', stuck: stuckAhead, place: Math.max(1, aheadOf(key) + (!out && strangerBusy ? 1 : 0)) };
  };
  /** What the record says last of a translation the engine tells nothing about now (rule 6: nothing is concluded from it). */
  const recordView = (key: string, e: TranslationEntry): JobView =>
    e.phase === 'queued'
      ? queuedView(key, e, false)
      : e.phase === 'started' && e.seen === 'running'
        ? { status: 'running', progress: e.progress ?? 0, max: e.progress != null ? 100 : 0, message: '', stuck: false }
        : e.phase === 'started' && e.seen === 'waiting'
          ? { status: 'pending', progress: 0, max: 0, message: '', stuck: false }
          : startingView(e.phase === 'extracting');
  /** The codes the window has a sentence for; any other failure is the engine's own words. */
  type Look = { hebrew: boolean; job: JobView | null; engineSilent?: true; notShown?: true; retime?: RetimeView | null };
  /** The re-time owed after a translation, as the window and Home say it under "Translated". */
  type RetimeView = { state: 'owed' | 'running' | 'done'; end: string | null; ms: number | null; progress: number | null };
  const retimeView = (e: TranslationEntry | null): RetimeView | null => {
    const r = e?.retime;
    if (!r || r.state === 'dropped') return null;
    if (r.state === 'done') return { state: 'done', end: r.end ?? null, ms: r.ms ?? null, progress: null };
    const t = r.state === 'out' && r.file ? timing.entries()[r.file] : undefined;
    return t?.act ? { state: 'running', end: null, ms: null, progress: t.act.progress ?? null } : { state: 'owed', end: null, ms: null, progress: null };
  };
  /**
   * How a translation asked from here is going: the record and the engine's job together (V4). Never waits for the line;
   * writes nothing: when the engine shows something the line must act on, the line is woken. `listed`: the whole job
   * list, read once by a caller that asks for several items. `engineSilent`: the job list could not be read, and what is
   * said is what the record saw last. `notShown`: the list was read, and holds nothing of this translation yet.
   */
  const viewOf = async (kind: Kind, id: number, listed?: Job[] | null): Promise<Look> => {
    const key = `${kind}:${id}`;
    const first = entryOf(key);
    const item = await readItem(kind, id);
    const hebrew = fullHebrew(item?.subtitles);
    if (!first || isEnded(first)) {
      if (first?.phase === 'failed') return { hebrew, job: failedView(first.reason ?? 'failed_reason', first.codec, first.words) };
      if (first?.phase === 'done' || hebrew) return { hebrew, job: hebrew ? null : { status: 'completed', progress: 0, max: 0, message: '', stuck: false }, ...(first?.retime ? { retime: retimeView(first) } : {}) };
      // Nothing asked from here (before this record, or in the engine's own screens): the translation the engine runs on
      // this item's files, never another title's, nor another episode's in the same folder.
      const jobs = listed !== undefined ? listed : await allJobs();
      const j = translationJobFor(jobs ?? [], stemOf(item?.path));
      return { hebrew, job: j ? jobView(j) : null };
    }
    if (first.phase === 'extracting') return { hebrew: false, job: startingView(true) };
    // Its English subtitles are pictures, being read on the Mac: how far the reading is.
    if (first.phase === 'reading') return { hebrew, job: { ...startingView(), message: 'reading', progress: ocr?.view(kind, id).stepPercent ?? 0, max: 100 } };
    // Its English tracks are pictures, and the sites are being searched for an English text subtitle: said as that.
    if (first.phase === 'queued' && first.enSearch?.state === 'out') return { hebrew, job: { ...startingView(), message: 'searching_english' } };
    const jobs = listed !== undefined ? listed : await allJobs();
    // Read again after the waits (rule 3): a request sent meanwhile is not judged by a list read before it.
    const e = entryOf(key);
    if (!e || isEnded(e) || e.askedAt !== first.askedAt || e.phase !== first.phase || e.phaseAt !== first.phaseAt) return e && !isEnded(e) ? { hebrew, job: recordView(key, e) } : viewOf(kind, id);
    if (!jobs) return { hebrew, job: recordView(key, e), engineSilent: true };
    const v = verdictOf(e, jobs, item, Date.now());
    if (v.act !== 'wait' && !(v.act === 'follow' && noted(e, v.job)) && !paused()) void kick();
    switch (v.act) {
      case 'follow':
        return { hebrew, job: jobView(v.job) };
      case 'done':
        return { hebrew: true, job: null };
      case 'fail':
        // The engine's own words stand for the code until the line has written it (as a followed job's failure always was).
        return { hebrew, job: failedView(v.reason === 'failed_reason' && v.words ? cutText(v.words, 500) : v.reason, null, v.words ? cutText(v.words, 500) : undefined) };
      case 'mark':
      case 'requeue':
      case 'wait': {
        // The engine's job ended, its Hebrew file not listed yet: the job as it is.
        if ('show' in v && v.show) return { hebrew, job: jobView(v.show) };
        if (e.phase === 'queued') {
          const busy = busyWith(jobs);
          return { hebrew, job: queuedView(key, e, busy.length > 0, busy.map(stuck).some(Boolean)) };
        }
        if (e.phase === 'started') {
          // The title unread: nothing can be said of its job but what the record saw last.
          if (!item) return { hebrew, job: recordView(key, e), engineSilent: true };
          // Asked, answered, and never seen in a list that was read: not shown yet. One seen before and missing now:
          // what the record saw last, until the line acts on it (it goes back into the line by itself).
          return e.jobId == null ? { hebrew, job: startingView(), notShown: true } : { hebrew, job: recordView(key, e) };
        }
        return { hebrew, job: startingView() };
      }
      case 'send':
        // Its turn only when it is the first of the line; behind another record it waits, with its place.
        // Waiting out the ten minutes after its job was counted lost: said as that, never as "starting".
        if (lostWaits(e, Date.now())) return { hebrew, job: { ...queuedView(key, e, false), message: 'lost_waiting' } };
        return { hebrew, job: aheadOf(key) ? queuedView(key, e, false) : startingView() };
      default:
        // It is being decided now (the next source, a request sent again, its turn).
        return { hebrew, job: startingView() };
    }
  };
  if (opts.parts) opts.parts.timing = { actOut: timing.actOut, rewritten: timing.rewritten, notRewritten: timing.notRewritten };
  if (opts.parts) {
    // For tests (and anyone who must wait for the line): until no turn of it is out; and its timer, fired by hand.
    opts.parts.idle = async () => {
      while (running) await running;
    };
    opts.parts.tick = () => kick();
  }

  /**
   * Translate into Hebrew with Gemini, for this one movie/episode (the viewer asks; never automatic).
   * From an English subtitle file, else the English track inside the video, else another language's file.
   * The request answers at once (the refusals that need no start aside): it writes the record (`queued`, CineHarbor's
   * own line) and wakes the line, which gives the engine one translation at a time.
   */
  app.post<{ Params: { kind: Kind; id: string }; Body: { title?: string; page?: string } | undefined }>('/api/subtitles/:kind/:id/translate', async (req, reply) => {
    if (!secrets.get().geminiApiKey) return reply.code(400).send({ error: 'gemini_not_set' });
    const { kind } = req.params;
    const id = Number(req.params.id);
    const key = `${kind}:${id}`;
    // In the line already (a second tap, a second device, a window left open across a restart, also while subtitles
    // are stopped): nothing more, and nothing asked of the engine.
    const inLine = entryOf(key);
    if (inLine && !isEnded(inLine)) return { ok: true, alreadyRunning: true, phase: inLine.phase };
    // Stopped on purpose: nothing new is taken (the hook lets this request through to look at the record first).
    const why = paused();
    if (why) return reply.code(503).send({ error: why });
    // A Hebrew file of this title is being re-timed: its job's end would put the old file back over the translation.
    const retimingHebrew = () => timing.retimeOn(kind, id, (t) => t.lang === 'he');
    if (retimingHebrew()) return reply.code(409).send({ error: 'retiming' });
    const r = await stack.bazarr().get<ItemRead>(queryOf(kind, id));
    // A full Hebrew subtitle is there already (often a human one): a translation would empty it at the
    // start and replace it with a machine one. A dialog whose list could not be read, or a second device
    // that is behind, still offers the button. A nearly empty one (a cut translation) may be replaced.
    if (fullHebrew(r.data[0]?.subtitles)) return reply.code(409).send({ error: 'hebrew_present' });
    if (!translationSources(r.data[0]?.subtitles ?? []).length) return reply.code(409).send({ error: 'no_source_subtitle' });
    // Read again after the wait (rule 3): a second tap at the same moment wrote it meanwhile.
    const was = entryOf(key);
    if (was && !isEnded(was)) return { ok: true, alreadyRunning: true, phase: was.phase };
    if (retimingHebrew()) return reply.code(409).send({ error: 'retiming' });
    const now = Date.now();
    const body = req.body ?? {};
    const title = cutText(String(body.title ?? '').trim() || String(r.data[0]?.title ?? '').trim() || key, 200);
    // Display only: a path of this app (a link on Home), never an address elsewhere.
    const page = typeof body.page === 'string' && /^\/[A-Za-z0-9]/.test(body.page) ? cutText(body.page, 200) : null;
    // Saved before anything is started (rule 1): the line carries it on, also after a restart.
    record(key, () => ({ kind, id, title, page, askedAt: now, phase: 'queued', phaseAt: now }));
    void kick();
    return { ok: true, starting: true };
  });

  /**
   * The translations asked from here (the record), each with its state as a look gives it: the one with the engine
   * first, then those waiting in the line in the order they were asked, then the ended ones of the last day, newest
   * first. Nothing asked: an empty list, and the engine is not asked (Home asks every half minute). One read of the job
   * list for all of them; the Hebrew file is looked at only for those not ended.
   */
  app.get('/api/subtitles/translations', async () => {
    const rec = readTranslations(store);
    const keys = Object.keys(rec);
    // Readings of picture subtitles asked by a tap (no translation yet): on the list too, with their step.
    const readingsOnly = ocr ? Object.entries(ocr.entries()).filter(([k, o]) => !ocrEnded(o) && !(rec[k] && !isEnded(rec[k]))) : [];
    if (!keys.length && !readingsOnly.length) return [];
    const why = paused();
    const open = keys.filter((k) => !isEnded(rec[k]));
    const jobs = !why && open.length ? await allJobs() : null;
    const rows: { key: string; kind: Kind; id: number; title: string; page: string | null; state: string; progress: number | null; step?: string | null; reason: string | null; words: string | null; codec: string | null; askedAt: number; endedAt: number | null; out: boolean; retime?: RetimeView | null }[] = [];
    for (const [key, o] of readingsOnly) {
      const v = ocr!.view(o.kind, o.id);
      rows.push({ key, kind: o.kind, id: o.id, title: o.title, page: o.page, state: 'reading', progress: v.stepPercent, step: v.step, reason: null, words: null, codec: null, askedAt: o.askedAt, endedAt: null, out: false });
    }
    for (const key of keys) {
      // A translation ended earlier, while a reading of the same title by a tap goes on: the reading's row stands for it.
      if (isEnded(rec[key]) && readingsOnly.some(([k]) => k === key)) continue;
      const e0 = rec[key];
      let state: string = e0.phase;
      let progress: number | null = null;
      let reason: string | null = e0.reason ?? null;
      let words: string | null = e0.words ?? null;
      let codec: string | null = e0.codec ?? null;
      let step: string | null = null;
      if (!isEnded(e0)) {
        if (why) {
          // Stopped on purpose: the line waits, and it is said why.
          state = 'paused';
          reason = why;
        } else {
          const v = await viewOf(e0.kind, e0.id, jobs).catch(() => null);
          const j = v?.job;
          if (v?.hebrew) state = 'done';
          else if (j?.status === 'starting' && j.message === 'reading') {
            state = 'reading';
            const ov = ocr?.view(e0.kind, e0.id);
            progress = ov?.stepPercent ?? null;
            step = ov?.step ?? null;
          } else if (j?.status === 'running') {
            state = 'running';
            progress = j.max ? Math.round((j.progress / j.max) * 100) : null;
          } else if (j?.status === 'pending' || j?.status === 'queued') state = 'waiting';
          else if (j?.status === 'failed') {
            state = 'failed';
            reason = j.message;
            words = j.words ?? null;
            codec = j.codec ?? null;
          } else state = 'starting';
        }
      }
      const e = entryOf(key) ?? e0;
      rows.push({ key, kind: e0.kind, id: e0.id, title: e0.title, page: e0.page, state, progress, ...(step ? { step } : {}), reason, words, codec, askedAt: e0.askedAt, endedAt: e.endedAt ?? null, out: isOut(e0), ...(e.retime ? { retime: retimeView(e) } : {}) });
    }
    const ended = (st: string) => st === 'done' || st === 'failed';
    const group = (r: (typeof rows)[number]) => (ended(r.state) ? 2 : r.out ? 0 : 1);
    rows.sort((a, b) => group(a) - group(b) || (group(a) === 2 ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : a.askedAt - b.askedAt));
    return rows.map(({ out: _out, ...r }) => r);
  });

  /** How a translation asked from here is going: Hebrew there yet, and Bazarr's job (progress, failure), or what the record kept. */
  app.get<{ Params: { kind: Kind; id: string } }>('/api/subtitles/:kind/:id/translate', async (req) => viewOf(req.params.kind, Number(req.params.id)));

  /**
   * The timing of a title's subtitle files (`.srt` files the engine lists): how far each stands from where it began, and a
   * move or a re-time out. A step asks for a TOTAL (`total`, ms, from the count that began at `origin`); a re-time is queued.
   */
  app.get<{ Params: { kind: Kind; id: string } }>('/api/subtitles/:kind/:id/timing', async (req, reply) => {
    const files = await timing.filesOf(req.params.kind, Number(req.params.id));
    // The engine did not answer: the plain answer every page knows (nothing can be said of the files).
    if (!files) return reply.code(503).send({ error: 'engines_unavailable' });
    return files.folderRead ? { files: files.files } : { files: files.files, folderRead: false };
  });
  app.post<{ Params: { kind: Kind; id: string }; Body: { path?: string; total?: number; origin?: number } }>('/api/subtitles/:kind/:id/timing', async (req, reply) =>
    timing.step(req.params.kind, Number(req.params.id), String(req.body?.path ?? ''), req.body?.total, req.body?.origin, reply),
  );
  app.post<{ Params: { kind: Kind; id: string }; Body: { path?: string } }>('/api/subtitles/:kind/:id/timing/retime', async (req, reply) => {
    const r = await timing.retime(req.params.kind, Number(req.params.id), String(req.body?.path ?? ''), reply);
    // Its timer follows it from here.
    arm();
    return r;
  });

  // The punctuation trial (routes/rtltrial.ts): extra Hebrew files beside one film's video, and their removal.
  rtlTrialRoutes({
    app,
    stack,
    store,
    paused,
    // Not wired (a test): it cannot be told whether the disk is there, so nothing is written.
    folderThere: (folder) => (opts.parts?.folderThere ? opts.parts.folderThere(folder) : null),
    hostPath: (p) => (opts.parts?.hostPath ? opts.parts.hostPath(p) : null),
    inLibrary: opts.parts?.inLibrary,
    // Plex asked alone: never `scanFolder`, which rewrites the folder's Hebrew files with the older fix first.
    askPlexScan: opts.askPlexScan,
  });

  /** The engine restarted, and answering again (tests replace it: a test never starts docker). */
  const restartEngine =
    opts.parts?.restartEngine ??
    (async () => {
      const { docker } = await import('../stack/docker.ts');
      await docker(['restart', 'cineharbor-bazarr']);
      const { waitFor } = await import('../engines/http.ts');
      await waitFor(() => stack.bazarr().status(), { timeoutMs: 120_000 });
    });
  /**
   * A translation stuck for good (Bazarr sends Gemini requests without a time limit, so one that never
   * answers holds its job "running" forever, and the jobs behind it wait). Bazarr cannot cancel a running
   * job, so it is restarted. Every job the engine had is gone with it, and nothing is ended here: the line sees a job it
   * had seen gone and puts that request back into the line by itself (`verdictOf`), and a window's new tap follows it.
   */
  app.post('/api/subtitles/translate/restart', async (_req, reply) => {
    // No container starts behind a hold's back: a subtitle engine restarted with its old definition while a disk's name
    // changes would make docker create the old name as an empty folder on the Mac's own disk.
    const { renameBusy } = await import('../system/diskrename.ts');
    if (stack.holds().length || (opts.state && renameBusy(opts.state))) return reply.code(409).send({ error: 'engines_held' });
    await restartEngine();
    moved.clear();
    // The owner asked for this restart: what it costs a translation is not a loss toward "cut", so the button can always be
    // used again. It costs only one out at the engine (`sending`, `started`); one already back in the line keeps its mark, so
    // that when it finds the Hebrew file its lost job wrote, it ends done.
    const atEngine = (x: { phase?: string }) => x.phase === 'sending' || x.phase === 'started';
    for (const [key, e] of liveEntries())
      if (e.lost && atEngine(e)) write(key, (x) => (x && x.askedAt === e.askedAt && !isEnded(x) && atEngine(x) ? { ...x, lost: 0 } : undefined));
    void kick();
    return { ok: true };
  });
  // Reading picture subtitles as text (routes/subocr.ts, docs 9.27), when wired: its own machine and record; the line
  // hands a request to it and takes it back from it.
  /**
   * An offline copy's request for a reading of its film's English picture subtitles (docs 11.28 F16): answers at once,
   * the reading runs in its own line, one at a time, with its own holds. A reading of the title already asked or under
   * way is that one (never a second reader); one asked since `since` (the copy's saved intent, rule 1) is the copy's own,
   * even ended, so a restart between the ask and its answer being saved never reads the film twice. Only of the video the
   * copy was made of (`file`, as the engines see it): another one there (replaced since) is refused (rule 5). `lang: he`
   * reads the film's Hebrew pictures (the copy found no English pictures to read and translate: K20), refused while a
   * Hebrew text file is there.
   */
  const askForFlight = async (a: { kind: Kind; id: number; title: string; page: string | null; file: string; since: number; lang?: 'he' | 'en' }): Promise<FlightAsk> => {
    if (!ocr) return { ok: false, why: 'unavailable' };
    const key = `${a.kind}:${a.id}`;
    const had = ocr.entryOf(key);
    if (had && (!ocrEnded(had) || had.askedAt >= a.since)) return { ok: true, askedAt: had.askedAt };
    const item = await readItem(a.kind, a.id);
    if (!item) return { ok: false, why: 'engine_silent', again: true };
    if (!item.path) return { ok: false, why: 'not_in_engine' };
    if (item.path !== a.file) return { ok: false, why: 'other_file' };
    const code = a.lang === 'he' ? 'he' : 'en';
    if (item.subtitles.some((x) => x.code2 === code && !x.forced && !!x.path && /\.srt$/i.test(x.path) && (x.file_size ?? MIN_SUB_BYTES) >= MIN_SUB_BYTES && !isOwnFile(store, keyOf({ path: x.path }), x.file_size ?? null)))
      return { ok: false, why: code === 'he' ? 'hebrew_present' : 'english_present' };
    // Read again after the wait (rule 3): a tap meanwhile asked it, or the copy's own ask came twice.
    const now = ocr.entryOf(key);
    if (now && (!ocrEnded(now) || now.askedAt >= a.since)) return { ok: true, askedAt: now.askedAt };
    const o = ocr.ask({ kind: a.kind, id: a.id, title: cutText(a.title.trim() || key, 200), page: a.page, by: 'flight', lang: a.lang });
    return o ? { ok: true, askedAt: o.askedAt } : { ok: false, why: 'engine_silent', again: true };
  };
  /** How the reading an offline copy asked stands (the records only), with the translation it handed over; null: gone. */
  const readingForFlight = (kind: Kind, id: number, askedAt: number): FlightReading | null => {
    const key = `${kind}:${id}`;
    const o = ocr?.entryOf(key);
    if (!o || o.askedAt < askedAt) return null;
    const phase: FlightReading['phase'] = o.phase === 'handed' ? 'read' : o.phase === 'failed' ? 'failed' : o.phase === 'waiting' ? 'waiting' : 'working';
    // The translation it handed over: the one it asked (`fromOcr`), or the one of the title already in the line then.
    // Replaced by a later one, or dropped from the record: no longer known (`gone`), never followed for ever.
    const tr = entryOf(key);
    const handedTo = o.handed === 'asked' || o.handed === 'in_line';
    const mine = !!tr && (tr.fromOcr === o.askedAt || (o.handed === 'in_line' && tr.askedAt <= (o.endedAt ?? o.phaseAt)));
    const translation: FlightReading['translation'] = !handedTo || phase !== 'read' ? undefined : !mine ? 'gone' : !isEnded(tr!) ? 'running' : tr!.phase === 'done' ? 'done' : 'failed';
    return {
      phase,
      ...(o.held && phase === 'waiting' ? { held: o.held } : {}),
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.handed ? { handed: o.handed } : {}),
      ...(translation ? { translation } : {}),
      ...(translation === 'failed' && tr?.reason ? { translationWhy: tr.reason } : {}),
    };
  };
  const ocrParts = opts.parts?.ocr;
  if (ocrParts) {
    ocr = ocrMachine({
      app,
      store,
      paused,
      // Not wired: nobody can be said to watch, so nothing heavy is begun.
      watching: () => (opts.parts?.watching ? opts.parts.watching() : null),
      folderThere: (folder) => (opts.parts?.folderThere ? opts.parts.folderThere(folder) : null),
      readItem: (kind, id) => readItem(kind, id),
      exec,
      docker: ocrParts.docker,
      root: ocrParts.root,
      containerRoot: ocrParts.containerRoot,
      handOver,
      wroteBeside: (p, bytes, sha1) => noteOwnFile(store, keyOf({ path: p }), { how: 'ocr', size: bytes, sha1, at: Date.now() }),
      ownHash: (p) => ownFileOf(store, keyOf({ path: p }))?.sha1 ?? null,
      isOwn: (p, size) => isOwnFile(store, keyOf({ path: p }), size),
      onFail: () => void kick(),
      watchEveryMs: ocrParts.watchEveryMs,
      marks: () => readMarksMode(store),
      madeHebrew: (o, folder) => {
        void engineRescan(`${o.kind}:${o.id}`, o as never);
        if (opts.scanFolder) void opts.scanFolder(o.kind === 'movie' ? 'movie' : 'tv', folder).catch(() => {});
      },
    });
    if (opts.parts) {
      opts.parts.ocrIdle = () => ocr!.idle();
      opts.parts.reading = { ask: askForFlight, now: readingForFlight };
    }
  }
  const kindOk = (k: string): k is Kind => k === 'movie' || k === 'episode';
  /**
   * How a reading of this title's picture subtitles stands (its record only: no engine is asked), and whether its English
   * tracks are known to be pictures (a translation looked at them, or a reading was asked).
   */
  app.get<{ Params: { kind: string; id: string } }>('/api/subtitles/:kind/:id/ocr', async (req, reply) => {
    const { kind } = req.params;
    if (!kindOk(kind)) return reply.code(404).send({ error: 'not_found' });
    const id = Number(req.params.id);
    if (!ocr) return { available: false, pictures: null, state: 'none' };
    const v = ocr.view(kind, id);
    const tr = readTranslations(store)[`${kind}:${id}`];
    const t = tr?.tracks && 'image' in tr.tracks ? tr.tracks : null;
    const pictures = v.state !== 'none' || (!!t && t.image > 0 && t.text === 0 && t.codecs.some((c) => c === 'hdmv_pgs_subtitle' || c === 'pgssub')) || (!!tr?.reason && /^image_/.test(tr.reason) && picturesArePgs(tr));
    // Read and handed over: the card goes on with the translation of the title, until it ends (the one this reading
    // asked, or one tapped by hand after it: 30 November 2026, the tapped one ran with no percent on the screen).
    if (v.state === 'handed' && tr && !isEnded(tr) && tr.askedAt >= (v.askedAt ?? 0)) {
      const look = await viewOf(kind, id).catch(() => null);
      const j = look?.job;
      if (look && !look.hebrew && j?.status !== 'failed') {
        const stepPercent = j?.status === 'running' && j.max ? Math.min(99, Math.round((100 * j.progress) / j.max)) : 0;
        return { available: true, pictures, ...v, step: 'translate', stepPercent, since: tr.askedAt, etaMs: null, heldSince: null, translation: j?.status ?? null };
      }
    }
    // A translation asked over a minute after the reading ended is its own (a tap, from another English file maybe):
    // the reading no longer says the translation it handed started (30 November 2026).
    const read = ocr.entryOf(`${kind}:${id}`);
    const later = v.state === 'handed' && !!tr && isEnded(tr) && !!read?.endedAt && tr.askedAt > read.endedAt + 60_000;
    return { available: true, pictures, ...v, ...(later ? { later: true } : {}) };
  });
  /** The reader's self-test, asked by hand: its image built if needed, its version, and "Hello" read back. */
  app.post('/api/subtitles/ocr/selftest', async (_req, reply) => {
    if (!ocr) return reply.code(404).send({ error: 'not_found' });
    return ocr.checkReader();
  });
  /** "Stop reading": the reading ends, its tool is ended and its work folder emptied (answers at once). */
  app.post<{ Params: { kind: string; id: string } }>('/api/subtitles/:kind/:id/ocr/stop', async (req, reply) => {
    const { kind } = req.params;
    if (!kindOk(kind) || !ocr) return reply.code(404).send({ error: 'not_found' });
    const stopped = await ocr.stop(`${kind}:${req.params.id}`);
    return { ok: true, stopped };
  });
  /** "Read the built-in English subtitles": a reading is asked (answers at once; the reading runs in the background). */
  app.post<{ Params: { kind: string; id: string }; Body: { title?: string; page?: string; track?: number; again?: boolean } | undefined }>('/api/subtitles/:kind/:id/ocr', async (req, reply) => {
    const { kind } = req.params;
    if (!kindOk(kind)) return reply.code(404).send({ error: 'not_found' });
    if (!ocr) return reply.code(501).send({ error: 'ocr_unavailable' });
    const id = Number(req.params.id);
    const live = ocr.entryOf(`${kind}:${id}`);
    if (live && !ocrEnded(live)) {
      // (A look now: what it waited for may be over.)
      void ocr.kick();
      return { ok: true, alreadyRunning: true };
    }
    const item = await readItem(kind, id);
    if (!item) return reply.code(503).send({ error: 'engines_unavailable' });
    // An English text file is there: nothing to read, unless it is the one a reading of ours wrote, unchanged ("Read
    // again", or another track): then the new reading replaces it.
    if (item.subtitles.some((x) => x.code2 === 'en' && !x.forced && !!x.path && /\.srt$/i.test(x.path) && (x.file_size ?? MIN_SUB_BYTES) >= MIN_SUB_BYTES && !isOwnFile(store, keyOf({ path: x.path }), x.file_size ?? null)))
      return reply.code(409).send({ error: 'english_present' });
    const body = req.body ?? {};
    const title = cutText(String(body.title ?? '').trim() || String(item.title ?? '').trim() || `${kind}:${id}`, 200);
    const page = typeof body.page === 'string' && /^\/[A-Za-z0-9]/.test(body.page) ? cutText(body.page, 200) : null;
    const track = typeof body.track === 'number' && Number.isInteger(body.track) ? body.track : undefined;
    ocr.ask({ kind, id, title, page, by: 'hand', track, again: body.again === true });
    return { ok: true, starting: true };
  });
  /** The English file a reading made, to see or keep (CineHarbor's own copy; the one beside the film is the same). */
  app.get<{ Params: { kind: string; id: string } }>('/api/subtitles/:kind/:id/ocr/file', async (req, reply) => {
    const { kind } = req.params;
    if (!kindOk(kind) || !ocr) return reply.code(404).send({ error: 'not_found' });
    const id = Number(req.params.id);
    const f = ocr.fileOf(kind, id);
    if (!f) return reply.code(404).send({ error: 'not_found' });
    const title = ocr.entryOf(`${kind}:${id}`)?.title ?? 'subtitles';
    const name = `${title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').trim() || 'subtitles'}.en.srt`;
    const text = await fsp.readFile(f, 'utf8');
    return reply
      .header('content-type', 'application/x-subrip; charset=utf-8')
      .header('content-disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .send(text);
  });

  // The line from before a restart goes on (V5): its first turn decides from the record and the engine.
  void kick();


  /**
   * Deletes one subtitle file (e.g. a bad translation), through Bazarr so its records follow. Only a file
   * of this movie/episode that Bazarr lists, never one inside the video.
   */
  app.post<{ Params: { kind: 'movie' | 'episode'; id: string }; Body: { path: string; seriesId?: number } }>('/api/subtitles/:kind/:id/delete', async (req, reply) => {
    const { kind } = req.params;
    const id = Number(req.params.id);
    const b = stack.bazarr();
    const r = await b.get<{ data: { subtitles: { code2: string; path: string | null; forced?: boolean; hi?: boolean }[]; sonarrSeriesId?: number }[] }>(kind === 'movie' ? `/movies?radarrid[]=${id}` : `/episodes?episodeid[]=${id}`);
    const sub = r.data[0]?.subtitles.find((x) => x.path && x.path === req.body?.path);
    if (!sub) return reply.code(404).send({ error: 'subtitle_not_found' });
    // Its re-time is out: the job's end would fail on a deleted file and leave its work file behind (subsyncer.py).
    if (timing.retimeOn(kind, id, (_t, k) => k === fileKey(sub.path!))) return reply.code(409).send({ error: 'retiming' });
    // A translation of this title waits in the line or runs: it translates from the title's English file, and a delete
    // of it under the translation ends it with "no such file" (30 November 2026). The English file goes once it ended.
    const live = entryOf(`${kind}:${id}`);
    if (sub.code2 === 'en' && live && !isEnded(live)) return reply.code(409).send({ error: 'translating_from' });
    const common = { language: sub.code2, forced: sub.forced ? 'True' : 'False', hi: sub.hi ? 'True' : 'False', path: sub.path! };
    const seriesId = req.body?.seriesId ?? r.data[0]?.sonarrSeriesId;
    if (kind === 'movie') await b.del('/movies/subtitles', { radarrid: id, ...common });
    else await b.del('/episodes/subtitles', { seriesid: seriesId ?? 0, episodeid: id, ...common });
    app.log.info(`Subtitles: deleted ${sub.path}`);
    timing.forget(kind, id, (_t, k) => k === fileKey(sub.path!));
    // Plex drops it from the subtitle list only after a scan of the folder; the scan alone left the title in Plex still
    // offering the deleted file, and a player that had it chosen could not start ("Item not known", 30 November 2026):
    // so the title itself is read again after the scan.
    const folder = sub.path!.replace(/\/[^/]*$/, '');
    const lib = kind === 'movie' ? 'movie' : 'tv';
    void (async () => {
      if (opts.scanFolder) await opts.scanFolder(lib, folder).catch(() => {});
      if (opts.refreshFolder) await opts.refreshFolder(lib, folder);
    })().catch((err) => app.log.info(`Subtitles: Plex could not be asked to read ${folder} again (${err})`));
    return { ok: true };
  });

  /**
   * The Hebrew and English `.srt` files beside the video that the engine does not list ("Film.Hebrew.srt": its match
   * takes off only a language tag of two or three letters). Shown in the window apart from the engine's own list
   * (`present`, which every other rule of the window and the translations reads), with their timing only: the engine
   * moves and re-times a file by its path, but deletes and replaces only what it lists. `besideRead` false: the folder
   * could not be read. `phonePlays`: of the files beside the video, the one of each language a copy for the phone takes.
   */
  const besideOf = async (video: string | undefined, listed: BazarrSub[] | undefined) => {
    if (!video || !opts.parts?.beside) return { beside: [] };
    const dir = video.replace(/\/[^/]*$/, '');
    const found = await opts.parts.beside(video).catch(() => null);
    // Not read (the disk asleep or away): said so, never as "none" (the window keeps the chips it showed).
    if (!found) return { beside: [], besideRead: false };
    // One form of the letters on both sides (the Mac's disk and the engine may write "é" differently).
    const listedAs = (p: string) => (listed ?? []).find((s) => !!s.path && s.path.normalize('NFC') === p.normalize('NFC'))?.path ?? null;
    const all = found.map((f) => ({ code2: f.lang, path: `${dir}/${f.name}`, phone: f.phone === true }));
    return {
      beside: all.filter((f) => !listedAs(f.path)).map(({ code2, path }) => ({ code2, path })),
      // The file of each language a copy for the phone takes (the first by name), listed by the engine or not.
      phonePlays: all.filter((f) => f.phone).map((f) => listedAs(f.path) ?? f.path),
    };
  };

  /** Subtitles currently on disk (or embedded) for a movie / an episode. */
  app.get<{ Params: { radarrId: string } }>('/api/subtitles/movie/:radarrId', async (req) => {
    const r = await stack.bazarr().get<{ data: { path?: string; subtitles: BazarrSub[]; missing_subtitles: BazarrSub[] }[] }>(`/movies?radarrid[]=${req.params.radarrId}`);
    const m = r.data[0];
    // The owner is looking at this title's subtitles: its folder gets a look for a Hebrew file not yet marked.
    if (m?.path) opts.lookFolder?.('movie', m.path.replace(/\/[^/]*$/, ''));
    return { present: m?.subtitles ?? [], missing: m?.missing_subtitles ?? [], ...(await besideOf(m?.path, m?.subtitles)) };
  });

  app.get<{ Params: { sonarrEpisodeId: string } }>('/api/subtitles/episode/:sonarrEpisodeId', async (req) => {
    const r = await stack.bazarr().get<{ data: { path?: string; subtitles: BazarrSub[]; missing_subtitles: BazarrSub[] }[] }>(`/episodes?episodeid[]=${req.params.sonarrEpisodeId}`);
    const e = r.data[0];
    if (e?.path) opts.lookFolder?.('tv', e.path.replace(/\/[^/]*$/, ''));
    return { present: e?.subtitles ?? [], missing: e?.missing_subtitles ?? [], ...(await besideOf(e?.path, e?.subtitles)) };
  });

  /**
   * Plex lists a subtitle file added later only after a scan of its folder (and its own background
   * work is off during a library move). The item's folder, as Bazarr knows it; not found: no scan.
   */
  const scanItemFolder = async (kind: 'movie' | 'episode', id: string) => {
    const r = await stack.bazarr().get<{ data: { path?: string }[] }>(kind === 'movie' ? `/movies?radarrid[]=${id}` : `/episodes?episodeid[]=${id}`).catch(() => null);
    const video = r?.data[0]?.path;
    if (video && opts.scanFolder) await opts.scanFolder(kind === 'movie' ? 'movie' : 'tv', video.replace(/\/[^/]*$/, ''));
  };

  /**
   * The subtitle sites now: which the engine asks, which rest, why, and until when only when exact (engines/subsites.ts).
   * A route of its own, so the search's answer keeps its shape for a page from before. One read, 10 s; nothing is saved.
   */
  app.get('/api/subtitles/sites', async () => ({ sites: (await readSites(stack.bazarr(), { restsFile: opts.parts?.restsFile, zone: opts.parts?.engineZone })).sites }));

  /** Manual search across all providers (can take ~30s). */
  app.get<{ Params: { radarrId: string } }>('/api/subtitles/movie/:radarrId/search', async (req) => {
    const r = await searchProviders(`/providers/movies?radarrid=${req.params.radarrId}`);
    return r.data.map(view).sort((a, b) => b.score - a.score);
  });

  app.get<{ Params: { sonarrEpisodeId: string } }>('/api/subtitles/episode/:sonarrEpisodeId/search', async (req) => {
    const r = await searchProviders(`/providers/episodes?episodeid=${req.params.sonarrEpisodeId}`);
    return r.data.map(view).sort((a, b) => b.score - a.score);
  });

  app.post<{ Params: { radarrId: string }; Body: { provider: string; subtitle: string; hi: boolean; forced: boolean; originalFormat: boolean; language?: string } }>(
    '/api/subtitles/movie/:radarrId/download',
    async (req, reply) => {
      const b = req.body;
      // A file of that language is being re-timed: the job's end would put the old file, re-timed, over the new one.
      // A page from before sends no language: which file it replaces cannot be told, so any re-time of the title holds it.
      if (timing.retimeOn('movie', Number(req.params.radarrId), (t) => !b?.language || t.lang === b.language)) return reply.code(409).send({ error: 'retiming' });
      // Marked from here to its answer (no await before): a re-time of that language's file is not asked meanwhile.
      await whileDownloading('movie', Number(req.params.radarrId), b?.language, () =>
        stack.bazarr().post(
          '/providers/movies',
          { radarrid: req.params.radarrId, provider: b.provider, subtitle: b.subtitle, hi: b.hi, forced: b.forced, original_format: b.originalFormat },
          180_000,
        ),
      );
      // The file of that language is replaced: its timing record starts anew.
      timing.forget('movie', Number(req.params.radarrId), (t) => !b.language || t.lang === b.language);
      void scanItemFolder('movie', req.params.radarrId).catch(() => {});
      return { ok: true };
    },
  );

  app.post<{ Params: { sonarrEpisodeId: string }; Body: { seriesId: number; provider: string; subtitle: string; hi: boolean; forced: boolean; originalFormat: boolean; language?: string } }>(
    '/api/subtitles/episode/:sonarrEpisodeId/download',
    async (req, reply) => {
      const b = req.body;
      if (timing.retimeOn('episode', Number(req.params.sonarrEpisodeId), (t) => !b?.language || t.lang === b.language)) return reply.code(409).send({ error: 'retiming' });
      await whileDownloading('episode', Number(req.params.sonarrEpisodeId), b?.language, () =>
        stack.bazarr().post(
          '/providers/episodes',
          { seriesid: b.seriesId, episodeid: req.params.sonarrEpisodeId, provider: b.provider, subtitle: b.subtitle, hi: b.hi, forced: b.forced, original_format: b.originalFormat },
          180_000,
        ),
      );
      timing.forget('episode', Number(req.params.sonarrEpisodeId), (t) => !b.language || t.lang === b.language);
      void scanItemFolder('episode', req.params.sonarrEpisodeId).catch(() => {});
      return { ok: true };
    },
  );
}
