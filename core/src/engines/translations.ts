/**
 * The translations into Hebrew asked from here, kept in the state store: CineHarbor's own line of them (the engine
 * is given one at a time), the intent of each request before it is sent, so that a restart in the middle carries
 * on, and a failure that came while no window was open, told after the fact (routes/subtitles.ts).
 */

export const TRANSLATIONS_KEY = 'subtitles.translations';

/** How long an ended entry is kept (shown on Home, said when a window opens). */
export const KEEP_ENDED_MS = 24 * 3_600_000;

/**
 * CineHarbor keeps the line itself and gives the subtitle engine one translation at a time (routes/subtitles.ts).
 * `queued`: asked, waiting for the engine to be free or for its turn. `extracting`: CineHarbor takes the English track
 * out of the video first (its turn, the engine free). `sending`: the intent of one request, saved before it is sent.
 * `started`: the engine answered the request. `reading`: every English track inside the video is a picture and the sites
 * had no English text, so the pictures are read as text on the Mac first (routes/subocr.ts); it is neither in the line
 * nor with the engine meanwhile, and goes back into the line, from the English file made, when the reading is done.
 * `done` and `failed` are ends.
 */
export type TranslationPhase = 'queued' | 'extracting' | 'reading' | 'sending' | 'started' | 'done' | 'failed';

export interface TranslationEntry {
  kind: 'movie' | 'episode';
  id: number;
  /** What to show (from the window's request, else what the engine calls it): display only, at most 200 characters. */
  title: string;
  /** The page of the title in this app (a path such as `/movies/7`), for the link on Home. */
  page: string | null;
  askedAt: number;
  phase: TranslationPhase;
  phaseAt: number;
  /** Queued: from when its time in the line counts (moved on while subtitles are stopped on purpose). */
  waitFrom?: number;
  /** The source of the request being sent or sent (`track:<id>`, or `file:<a hash of its path>`: no path is kept). */
  src?: string;
  /** That source is a track inside the video: only then can its job be the engine's "cannot read this track". */
  track?: boolean;
  /** When the request was sent, and how many times this source was sent (at most three). */
  sentAt?: number;
  sends?: number;
  /**
   * The request failed or was cut on its way (it may never have reached the engine), and when: sent again only a minute
   * after the later of `sentAt` and this (the engine may still list it).
   */
  sendError?: string;
  sendErrorAt?: number;
  /** The job numbers the engine listed right before the request: a job new since then is the request's own. */
  jobsBefore?: number[];
  /** Sources that failed so far as an image, or as a track the engine cannot read (`failedAs` says how). */
  tried?: string[];
  failedAs?: { image: boolean; unreadable: (string | null)[] };
  /**
   * The English tracks inside the video, looked at once before the first track is sent (ffprobe in the engine's container,
   * engines/subextract.ts): how many are pictures, text, or a format not known here, and their formats. `failed`: the look
   * did not answer, and the engine's own answer tells instead. With every English track a picture none of them is sent.
   */
  tracks?: { at: number; image: number; text: number; other: number; codecs: string[] } | { at: number; failed: true };
  /**
   * The subtitle sites searched for an English text subtitle, because every English track inside the video is a picture
   * (once per request; the intent `out` is saved before the search). `got`: one was downloaded (`provider`), and the next
   * turn translates from it; `none`: the sites had none (`found`: how many results they gave in other languages);
   * `resting`: every site rests (its daily limit, or its own trouble); `failed`: the search or the download did not
   * answer (`words`, Core's own). `tries`: searches begun (one cut by a restart is begun again once).
   */
  enSearch?: { state: 'out' | 'got' | 'none' | 'resting' | 'failed'; at: number; tries: number; provider?: string; found?: number; words?: string; gotAt?: number };
  /**
   * The English subtitle downloaded from a site (`enSearch` `got`) is on the disk beside the film under the engine's name
   * for it (`<video>.en.srt`), whether or not the engine lists it yet: it is the request's first source (30 November
   * 2026: the line's next turn read the title before the engine listed the new file, and ended the request "pictures").
   */
  fetched?: boolean;
  /**
   * The next source is a file the engine does not list yet (the one the reading made, the one taken out of the video, the
   * one downloaded): the engine refuses a translate request for a path it does not list (Bazarr 1.6.2: 400 "Invalid
   * source language code", no job). Since when the line waits for it, when it last asked the engine to look at the
   * title's files again, and how many times (9.1 I14).
   */
  listAsk?: { at: number; last: number; n: number };
  /** How many times the engine refused a request at once (400: no job made); the second is the end. */
  refused?: number;
  /**
   * How many times the line put this request back as lost while the engine listed a FAILED job under its job number, in
   * words it could not take as this title's (State now calls out two: a translation retried while its jobs end failed).
   */
  failedUnder?: number;
  /**
   * The reading of the pictures this request waits for, or waited for (the reading's own `askedAt`, its mark in
   * `subtitles.ocr`), and the reading this request was made from: a reading hands over once, also across a restart.
   */
  ocrAt?: number;
  fromOcr?: number;
  /** The English track was taken out of the video for this request (tried once), and the file was made. */
  extracted?: boolean;
  made?: boolean;
  /**
   * How many times taking the track out of the video was begun (a run cut by a stop on purpose not counted): a run the
   * container did not run at all goes back into the line, and the third ends as a run that failed.
   */
  extractRuns?: number;
  /** What the engine said last about its job, while it had one: in line or running, and how far. */
  seen?: 'waiting' | 'running';
  progress?: number | null;
  /** The engine's job number once seen (the way back to the job after a restart). */
  jobId?: number | null;
  /** The job's start time as the engine gave it when it was first seen running: the same number with the same start is the same job, whatever the engine calls it now. */
  jobRun?: string;
  /** When a list that was read first missed the job seen before (lost once missing for 20 s: back into the line). */
  goneAt?: number;
  /** How many times the engine lost this request's job (stopped or restarted under it): back into the line at most twice. */
  lost?: number;
  /** When its job was last counted lost: sent again only ten minutes later (the job may be working all the same). */
  lostAt?: number;
  /** The title's download rows (acts 1-4) right before the first request, counted per file name: a Hebrew file found later is the translation's own only when no download of it was added since. */
  dlBefore?: Record<string, number>;
  /** The Hebrew files the engine listed when the request was sent: the one new after it is the translation's own. */
  heBefore?: string[];
  /** When the engine was first seen to call the job ended with no Hebrew file listed (a minute is given for the file). */
  endSeenAt?: number;
  /** A failure's code (the window's sentence), the engine's own words (cut to 500), the track's format. */
  reason?: string;
  words?: string;
  codec?: string | null;
  endedAt?: number;
  /**
   * A re-time to the sound of the new Hebrew file, owed after a translation made from an English file the engine listed
   * (routes/subtiming.ts): `owed` until the line asks it, `out` while it runs (`file`: the file's name in the timing
   * record), `done` with its end, `dropped` when it could not be asked within a day.
   */
  retime?: { state: 'owed' | 'out' | 'done' | 'dropped'; owedAt: number; file?: string; end?: string; ms?: number | null; at?: number };
}

export type TranslationRecord = Record<string, TranslationEntry>;

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

export const cutText = (s: string | null | undefined, n: number) => (s ?? '').slice(0, n);

const ended = (e: TranslationEntry) => e.phase === 'done' || e.phase === 'failed';

/** The record, without the entries that ended more than a day ago. */
export function readTranslations(state: Store, now = Date.now()): TranslationRecord {
  const all = state.get<TranslationRecord>(TRANSLATIONS_KEY) ?? {};
  const out: TranslationRecord = {};
  for (const [k, e] of Object.entries(all)) {
    if (!e || typeof e !== 'object') continue;
    if (ended(e) && now - (e.endedAt ?? e.phaseAt ?? 0) > KEEP_ENDED_MS) continue;
    out[k] = e;
  }
  return out;
}

/**
 * One read-change-write of one entry, with nothing awaited in the middle (two requests at once cannot lose
 * each other's change). `change` gets the entry (or null) and returns the new one, null to drop it, or
 * undefined to leave the record as it is.
 */
export function changeTranslation(state: Store, key: string, change: (e: TranslationEntry | null) => TranslationEntry | null | undefined, now = Date.now()) {
  const all = readTranslations(state, now);
  const next = change(all[key] ?? null);
  if (next === undefined) return all[key] ?? null;
  if (next === null) delete all[key];
  else all[key] = next;
  state.set(TRANSLATIONS_KEY, all);
  return next;
}

export const isEnded = ended;

/**
 * The engine could not take the subtitle track out of the video (a format it has no reader for, such as an
 * MP4's own text format `mov_text`): its whole job text is the failure, and names no file. The format's name
 * when the text has one. Image tracks are told apart first (they have their own sentence and their own way on).
 */
export function unreadableFailure(text: string): { codec: string | null } | null {
  if (/image[- ]based|bitmap|dvd_subtitle|hdmv_pgs|pgs/i.test(text)) return null;
  if (!/unsupported[^.]*codec|failed to extract|could not extract|cannot extract|unable to extract/i.test(text)) return null;
  const codec = /codec[:\s]+([a-z0-9_]+)/i.exec(text)?.[1] ?? null;
  return { codec: codec ? codec.toLowerCase() : null };
}

/**
 * The English files CineHarbor made from the film itself and wrote beside it: read from its picture subtitles (9.27) or
 * taken out of a text track (9.14). Their times are the film's own, so a translation made from one never gets a re-time
 * to the sound (30 November 2026: the re-time after a translation from the read file moved the Hebrew off). By the
 * file's name in the records (a hash of its path, no path kept) and its size when written: a file of the same name and
 * another size (a site's download put in its place) is not one of them. The newest 200.
 */
export const OWN_FILES_KEY = 'subtitles.ownFiles';
export type OwnFile = { how: 'ocr' | 'extract' | 'translation'; size: number; at: number; sha1?: string };

export function noteOwnFile(state: Store, key: string, f: OwnFile) {
  const all = { ...(state.get<Record<string, OwnFile>>(OWN_FILES_KEY) ?? {}), [key]: f };
  const kept = Object.entries(all).sort(([, a], [, b]) => b.at - a.at).slice(0, 200);
  state.set(OWN_FILES_KEY, Object.fromEntries(kept));
}

/** A file CineHarbor made from the film: the same name, and the same size when the engine lists one. */
export function isOwnFile(state: Store, key: string, size: number | null | undefined): boolean {
  const f = (state.get<Record<string, OwnFile>>(OWN_FILES_KEY) ?? {})[key];
  return !!f && (size == null || size === f.size);
}

/** The record of a file CineHarbor made, by its name in the records; null when it made none of that name. */
export const ownFileOf = (state: Store, key: string): OwnFile | null => (state.get<Record<string, OwnFile>>(OWN_FILES_KEY) ?? {})[key] ?? null;
