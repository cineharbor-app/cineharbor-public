/**
 * Reading a film's built-in English picture subtitles (Blu-ray PGS) as text, on the Mac: the record of each reading,
 * and the plain parts of it (which track, the reader's command, its answer, the subtitle file made). The machine that
 * runs a reading is routes/subocr.ts; docs/STATE-MACHINES.md 9.27. For an offline copy whose film has no English
 * pictures, its Hebrew picture subtitles are read the same way with the Hebrew model, and not translated (9.27 K20).
 *
 * Why a reader at all, and why this one (the owner asked for it, 30 November 2026): a film whose English subtitles are
 * only pictures cannot be translated, and the subtitle sites often have no English text for a 2160p disc. Tesseract
 * (English, its small "fast" model) reads them; it runs in a container of its own made from one image, named by its
 * digest so that it never changes under CineHarbor, with no network, two processors and one gigabyte at most. No
 * picture leaves the Mac: only the text, once read, goes to the translation, as any English subtitle does.
 */

export const OCR_KEY = 'subtitles.ocr';

/** The language a reading reads: the film's English pictures (then translated), or its Hebrew ones (docs 9.27 K20). */
export type OcrLang = 'en' | 'he';
/** Tesseract's model of each language (both in the image built: READER_DOCKERFILE). */
export const OCR_MODEL: Record<OcrLang, string> = { en: 'eng', he: 'heb' };

/**
 * The reader: Tesseract 5.3.4 with its English and Hebrew models, from Alpine 3.20's own packages, in an image CineHarbor builds
 * once on the Mac (`docker build`, this file below). Why not a ready image: the one first chosen
 * (jitesoft/tesseract-ocr:5.5.4-alpine) could not start at all on the owner's Mac (30 November 2026: exit code 127 at
 * every run): its picture library needs libwebpmux.so.3, which that image does not hold, on arm64 and amd64 alike.
 * Alpine's packages are built and tested together, and Alpine 3.20 no longer changes (its support ended in April 2026),
 * so the exact versions named stay what they are. The tag carries a hash of the recipe: a changed recipe is a new image.
 */
export const READER_DOCKERFILE = [
  'FROM alpine:3.20.3',
  // Hebrew (2 December 2026): a film whose Hebrew subtitles are pictures, with no English pictures to read and translate.
  'RUN apk add --no-cache tesseract-ocr=5.3.4-r0 tesseract-ocr-data-eng=5.3.4-r0 tesseract-ocr-data-heb=5.3.4-r0 && /usr/bin/tesseract --version && /usr/bin/tesseract --list-langs && adduser -D -H -u 472 reader',
  'USER reader',
  '',
].join('\n');
const recipeHash = (() => {
  let h = 0x811c9dc5;
  for (const ch of READER_DOCKERFILE) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
})();
export const READER_IMAGE = `cineharbor-ocr-reader:5.3.4-${recipeHash}`;
/** Its container's name: one reading at a time on the Mac, also across a restart of CineHarbor (an old one is removed first). */
export const OCR_CONTAINER = 'cineharbor-ocr';
/** What the container may use: the Mac stays free for a film and for Plex. */
export const OCR_CPUS = '2';
export const OCR_MEMORY = '1g';

/** Pictures read by one run of the reader: a run takes a minute or two, so a viewing that begins waits that long at most. */
export const BATCH = 150;
/** One run of the reader, at most (it is ended inside its container a little before). */
export const BATCH_LIMIT_MS = 10 * 60_000;
/** Taking the picture track out of the film reads the whole film from its disk (a 2160p film: 60 GB, minutes). */
export const EXTRACT_LIMIT_MS = 40 * 60_000;
/** The look at the film's tracks. */
export const LOOK_LIMIT_MS = 30_000;
/** Building the reader's image the first time (Alpine's packages fetched: about 40 MB). */
export const BUILD_LIMIT_MS = 15 * 60_000;
/** The reader's self-test, each of its two runs. */
export const SELF_TEST_LIMIT_MS = 60_000;
/** The record of the reader's last self-test (the report and the reading read it). */
export const READER_KEY = 'subtitles.ocrReader';
/** A quick step in the subtitle engine's container (a folder, a name, a copy). */
export const STEP_LIMIT_MS = 30_000;
/** The reader's time for one film, all runs together: past it the reading ends ("took too long"). */
export const FILM_LIMIT_MS = 3 * 3_600_000;
/** A reading that waits (its turn, a viewing, subtitles stopped, its disk away) ends after this long. */
export const WAIT_LIMIT_MS = 12 * 3_600_000;
/** An ended reading is kept (with its English file in CineHarbor's own folder) this long. */
export const KEEP_ENDED_MS = 7 * 24 * 3_600_000;
/** A phase found running when CineHarbor starts was cut by a restart: carried on, at most this many times. */
export const MAX_CUTS = 3;
/** Runs of the reader that failed in a row, and fetches of its image that failed, before the reading ends. */
export const MAX_FAILS = 3;
/** Fewer pictures than this is a track of signs, not the film's subtitles. */
export const MIN_PICTURES = 20;

/**
 * `waiting`: asked, not begun (its turn, a viewing, subtitles stopped, its disk away). `extract`: the picture track is
 * taken out of the film. `ocr`: the reader reads the pictures, a run at a time. `clean`: the text is cleaned and the
 * English file is written beside the film. `ready`: written; the translation is asked next. `handed` and `failed` are ends.
 */
export type OcrPhase = 'waiting' | 'extract' | 'ocr' | 'clean' | 'ready' | 'handed' | 'failed';

export interface OcrCounts {
  /** Pictures in the track, and those the reader found no text in. */
  images: number;
  empty: number;
  /** Lines of text in the file made, and subtitles. */
  lines: number;
  cues: number;
  words: number;
  /** Words mended by the clean-up, and words in no list after it. */
  fixed: number;
  unknown: number;
  /** Sound notes and lines with no letter left out. */
  dropped: number;
}

export interface OcrEntry {
  kind: 'movie' | 'episode';
  id: number;
  /** Display only (at most 200 characters), and the page in this app. */
  title: string;
  page: string | null;
  /**
   * Who asked: the owner's tap, a translation whose English tracks are pictures (routes/subtitles.ts), or an offline
   * copy for a flight whose film has only picture subtitles inside (offline/offline.ts, docs 11.28 F16).
   */
  by: 'hand' | 'translation' | 'flight';
  /** The language read: absent is English (read, then translated); `he` is a film's Hebrew pictures, read as they are. */
  lang?: 'he';
  askedAt: number;
  phase: OcrPhase;
  phaseAt: number;
  /** Why it waits now, and since when (said on the screen): another reading first, a viewing, subtitles stopped, the disk. */
  held?: 'turn' | 'watching' | 'paused' | 'disk' | 'engine';
  heldAt?: number;
  /** The track read (its number in the film) and those left to try after it (a track of signs is passed over). */
  track?: number;
  next?: number[];
  /** The run of the extraction now: its own part file's mark. */
  runAt?: number;
  /** The film's English picture tracks, as looked at (best first), and the one the owner chose (`wanted`). */
  tracks?: TrackInfo[];
  wanted?: number;
  /** Asked as "Read them again": a Hebrew file there that is not ours is kept, and the window says so. */
  again?: boolean;
  /** The reader's version that made it (OCR_VERSION; none: 1). */
  version?: number;
  /** What the check against the film's own stream found (the report prints it). */
  film?: FilmEvidence;
  /**
   * The film's length (ffprobe), and how far into it the extraction has come (ffmpeg's own progress, read every few
   * seconds while it runs): the window's percent of that step.
   */
  durationMs?: number;
  outMs?: number;
  /** Pictures in the track, and how many have been read so far. */
  images?: number;
  read?: number;
  /** The reader's time used for this film (ms), runs that failed in a row, fetches of its image that failed. */
  ranMs?: number;
  fails?: number;
  pulls?: number;
  /** Phases cut by a restart of CineHarbor so far. */
  cuts?: number;
  counts?: OcrCounts;
  /**
   * What came of the hand-over to the translation. `file_there`: a file of the English subtitle's name was beside the
   * film already, so the read file was not written there (`notBeside`); it is kept to download, and not translated from.
   */
  handed?: 'asked' | 'in_line' | 'no_key' | 'hebrew_present' | 'hebrew_kept' | 'file_there' | 'hebrew_read';
  notBeside?: true;
  /** A failure's code (the window's sentence), and Core's own words for "Details" (never a path). */
  reason?: string;
  words?: string;
  endedAt?: number;
}

export type OcrRecord = Record<string, OcrEntry>;

/**
 * An offline copy's request for a reading (docs 11.28 F16). `ok`: a reading of the title is asked or under way (its
 * `askedAt`). Refused: `english_present` (an English text file beside the film: nothing to read), `other_file` (the
 * subtitle engine names another video for the title than the copy was made of), `not_in_engine` (the engine has no
 * such title), `unavailable` (no reading on this Core). `again`: the answer told nothing (the engine silent), ask later.
 */
export type FlightAsk = { ok: true; askedAt: number } | { ok: false; why: 'english_present' | 'hebrew_present' | 'other_file' | 'not_in_engine' | 'unavailable' | 'engine_silent'; again?: true };

/**
 * How a reading asked for an offline copy stands, from the records only (no engine asked): `waiting` (its turn, a
 * viewing…: `held`), `working`, `read` (ended with the English file written: `handed` says what came of the Hebrew), or
 * `failed` (`reason`). `translation`: the Hebrew translation it handed over. A Hebrew reading ends `read` with `handed:
 * hebrew_read` (its file is the Hebrew one: nothing is translated).
 */
export interface FlightReading {
  phase: 'waiting' | 'working' | 'read' | 'failed';
  held?: string;
  reason?: string;
  handed?: string;
  /** `gone`: replaced by a later translation of the title, or no longer in the record (not known how it ended). */
  translation?: 'running' | 'done' | 'failed' | 'gone';
  translationWhy?: string;
}
type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

export const ocrEnded = (e: OcrEntry) => e.phase === 'handed' || e.phase === 'failed';

/** The record, without the entries that ended more than a week ago. */
export function readOcr(state: Store, now = Date.now()): OcrRecord {
  const all = state.get<OcrRecord>(OCR_KEY) ?? {};
  const out: OcrRecord = {};
  for (const [k, e] of Object.entries(all)) {
    if (!e || typeof e !== 'object') continue;
    if (ocrEnded(e) && now - (e.endedAt ?? e.phaseAt ?? 0) > KEEP_ENDED_MS) continue;
    out[k] = e;
  }
  return out;
}

/** One read-change-write of one entry, nothing awaited in the middle. Undefined from `change` leaves it as it is. */
export function changeOcr(state: Store, key: string, change: (e: OcrEntry | null) => OcrEntry | null | undefined, now = Date.now()) {
  const all = readOcr(state, now);
  const next = change(all[key] ?? null);
  if (next === undefined) return all[key] ?? null;
  if (next === null) delete all[key];
  else all[key] = next;
  state.set(OCR_KEY, all);
  return next;
}

/** The work folder of one reading, under CineHarbor's own folder (never beside the film). */
export const workName = (key: string) => key.replace(/[^a-z0-9]/gi, '-');

type Stream = { index?: number; codec_name?: string; tags?: Record<string, string | undefined> & { language?: string; title?: string }; disposition?: { forced?: number; hearing_impaired?: number; comment?: number } };

/** The language marks of each language's tracks (`he-IL` too). */
const LANG_TAG: Record<OcrLang, RegExp> = { en: /^(en|eng|english)(-.*)?$/i, he: /^(he|heb|iw|hebrew)(-.*)?$/i };

/** One English picture track of a film: its number, its title, whether it is for the deaf, and its count of pictures (the file's own statistics, when it has them). */
export type TrackInfo = { index: number; title: string | null; deaf: boolean; frames: number | null };

/** The picture tracks of a language to read (English unless said), best first, with what tells them apart (the window lets the owner choose one). */
export function pictureTrackList(probeJson: string, lang: OcrLang = 'en'): TrackInfo[] {
  const streams = (JSON.parse(probeJson) as { streams?: Stream[] }).streams;
  if (!Array.isArray(streams)) throw new Error('not a list of tracks');
  const title = (s: Stream) => s.tags?.title ?? '';
  const frames = (s: Stream) => {
    const k = Object.keys(s.tags ?? {}).find((t) => /^NUMBER_OF_FRAMES(-|$)/i.test(t));
    const n = k ? Number(s.tags![k]) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  return streams
    .filter((s) => typeof s.index === 'number' && PGS.has((s.codec_name ?? '').toLowerCase()) && LANG_TAG[lang].test(s.tags?.language ?? ''))
    .filter((s) => !s.disposition?.forced && !/forced|signs?\b/i.test(title(s)))
    .filter((s) => !s.disposition?.comment && !/comment/i.test(title(s)))
    .map((s) => ({ index: s.index!, title: title(s).slice(0, 60) || null, deaf: !!s.disposition?.hearing_impaired || /\b(sdh|hi|cc|deaf)\b/i.test(title(s)), frames: frames(s) }))
    .sort((a, b) => Number(a.deaf) - Number(b.deaf));
}

/** The look at a film's subtitle tracks, with each track's title and marks (to pass over signs, commentary, and notes for the deaf). */
export const ocrLookArgs = (video: string) => ['timeout', '-s', 'KILL', '25', 'ffprobe', '-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name:stream_tags:stream_disposition=forced,hearing_impaired,comment:format=duration', '-of', 'json', video];

/**
 * The reader's version: a reading made by an older one may be read again (0.9.345: the fill of the letters is found by
 * its shape, an object's flags are read right, the track keeps the film's own timestamps, and a self-check stands
 * between the track and the file).
 */
export const OCR_VERSION = 3;

/** The self-check's look at the extracted file: ffprobe's own packet times (one per segment). */
export const checkArgs = (file: string) => ['timeout', '-s', 'KILL', '50', 'ffprobe', '-v', 'error', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file];

/**
 * The self-check: the first and last presentation times we read, and how many there are, against ffprobe's own list of
 * the same file. Null when they agree (half a second, 1% of the count); else Core's words for what differs.
 */
export function selfCheck(ours: number[], packetText: string): string | null {
  // (Blank lines, and anything that is not a time, are no packet: an empty line is not 0 s.)
  const ff = [...new Set(packetText.split('\n').map((l) => l.trim()).filter((l) => /^\d+(\.\d+)?$/.test(l)).map((l) => Math.round(Number(l) * 1000)))].sort((a, b) => a - b);
  const mine = [...new Set(ours)].sort((a, b) => a - b);
  if (!ff.length || !mine.length) return ff.length === mine.length ? null : `presentations: ours ${mine.length}, ffprobe ${ff.length}`;
  const s = (n: number) => (n / 1000).toFixed(3);
  if (Math.abs(ff[0] - mine[0]) > 500) return `first subtitle: ours ${s(mine[0])} s, ffprobe ${s(ff[0])} s`;
  if (Math.abs(ff[ff.length - 1] - mine[mine.length - 1]) > 500) return `last subtitle: ours ${s(mine[mine.length - 1])} s, ffprobe ${s(ff[ff.length - 1])} s`;
  if (Math.abs(ff.length - mine.length) > Math.max(2, ff.length / 100)) return `presentations: ours ${mine.length}, ffprobe ${ff.length}`;
  return null;
}

/** The film's length from the same look, in ms; null when it does not say. */
export function filmDurationMs(probeJson: string): number | null {
  try {
    const d = Number((JSON.parse(probeJson) as { format?: { duration?: string | number } }).format?.duration);
    return Number.isFinite(d) && d > 0 ? Math.round(d * 1000) : null;
  } catch {
    return null;
  }
}

/**
 * How far into the film ffmpeg has come, from the file it writes its progress to (`-progress`): the last `out_time_us`
 * (or `out_time_ms`, which ffmpeg also writes in microseconds), in ms; null when there is none yet.
 */
export function progressOutMs(text: string): number | null {
  const all = [...text.matchAll(/^out_time_(?:us|ms)=(\d+)$/gm)];
  if (!all.length) return null;
  return Math.round(Number(all[all.length - 1][1]) / 1000);
}

/** The Blu-ray picture formats the reader is given (a DVD's VobSub is another format, not read here). */
const PGS = new Set(['hdmv_pgs_subtitle', 'pgssub']);

/**
 * The English picture tracks of a film to read, best first: never forced (signs only) or commentary; plain ones before
 * those for the deaf (their sound notes are left out anyway, but a plain track has fewer). Throws on an answer that is
 * not ffprobe's list.
 */
export function pictureTracks(probeJson: string): number[] {
  return pictureTrackList(probeJson).map((t) => t.index);
}

/** Taking one track out of the film as it is (no conversion), into a `.sup` file: ffmpeg in the subtitle engine's container. */
/**
 * `-copyts`: the track keeps the film's own timestamps. Without it ffmpeg moves every time by the film's start time (a
 * public sample with a start of 0.042 s came out 42 ms early; a film whose timestamps begin later comes out that much
 * early), while a player times a subtitle file by the film's own timestamps.
 */
export const extractArgs = (video: string, track: number, part: string, progress: string) => ['timeout', '-s', 'KILL', String(Math.round((EXTRACT_LIMIT_MS - 60_000) / 1000)), 'ffmpeg', '-nostdin', '-v', 'error', '-y', '-copyts', '-progress', progress, '-i', video, '-map', `0:${track}`, '-c:s', 'copy', '-f', 'sup', part];

/**
 * One run of the reader over the pictures listed in `list` (a file of the work folder), as docker's arguments: no
 * network, the work folder read-only, its processors and memory capped, ended inside a little before Core gives up.
 * Tesseract is run once per picture, in one container, and each answer (its table, TSV) is printed under the picture's
 * own file name (`##CINEHARBOR-PAGE <name>` ... `##CINEHARBOR-END <name> <exit code>`): a text is given to a picture by
 * its name, never by its place in one long answer, where a page the reader skips or doubles would move every text after
 * it onto the next picture's time (30 November 2026: "the subtitles appear long seconds before the point in the film").
 * The language's model is the loop's second argument (`eng`, `heb`).
 */
export function readerArgs(hostWork: string, list: string, lang: OcrLang = 'en'): string[] {
  return [
    'run', '--rm', '--name', OCR_CONTAINER,
    '--network', 'none', '--read-only', '--cpus', OCR_CPUS, '--memory', OCR_MEMORY, '--pids-limit', '64',
    '--tmpfs', '/tmp:size=64m', '--security-opt', 'no-new-privileges', '--log-driver', 'none', '--user', 'reader',
    '-e', 'OMP_THREAD_LIMIT=1',
    '-v', `${hostWork}:/work:ro`,
    // Explicit, by full path: busybox's timeout and the package's tesseract, both in the image built (READER_DOCKERFILE).
    '--entrypoint', '/usr/bin/timeout',
    READER_IMAGE,
    '-s', 'KILL', String(Math.round((BATCH_LIMIT_MS - 30_000) / 1000)),
    '/bin/sh', '-c', READER_LOOP, 'sh', `/work/${list}`, OCR_MODEL[lang],
  ];
}

/** The loop inside the reader's container: each picture of the list read on its own, its answer under its name. */
export const READER_LOOP =
  'bad=0; while IFS= read -r f; do [ -n "$f" ] || continue; n="${f##*/}"; printf \'##CINEHARBOR-PAGE %s\\n\' "$n"; ' +
  '/usr/bin/tesseract "$f" stdout -l "$2" --psm 6 -c tessedit_create_tsv=1; c=$?; [ "$c" = 0 ] || bad=$c; ' +
  'printf \'\\n##CINEHARBOR-END %s %s\\n\' "$n" "$c"; done < "$1"; exit $bad';

/**
 * The reader's answer for a run: each picture's lines by its file name (`00012.pgm`), and the names it ended (with the
 * reader's exit code). A form feed, a blank page or anything between the marks is only that picture's.
 */
export function readPages(out: string): { pages: Map<string, string[]>; ended: Map<string, number> } {
  const pages = new Map<string, string[]>();
  const ended = new Map<string, number>();
  let name: string | null = null;
  let body: string[] = [];
  for (const row of out.split('\n')) {
    const start = /^##CINEHARBOR-PAGE (\S+)\s*$/.exec(row);
    const end = /^##CINEHARBOR-END (\S+) (\d+)\s*$/.exec(row);
    if (start) {
      name = start[1];
      body = [];
    } else if (end) {
      if (name === end[1]) {
        pages.set(name, readTsv(body.join('\n')).get(1) ?? []);
        ended.set(name, Number(end[2]));
      }
      name = null;
    } else if (name) body.push(row);
  }
  return { pages, ended };
}

/**
 * The reader's self-test, run right after its image is built and once per start of CineHarbor before the first film
 * (and on demand): its version, then a generated picture of "Hello" (`helloPgm`, in `hostDir`) read back, and one of
 * "שלום" (`shalomPgm`) read back with the Hebrew model.
 */
export function selfTestArgs(hostDir: string): { version: string[]; hello: string[]; hebrew: string[] } {
  const common = ['run', '--rm', '--name', `${OCR_CONTAINER}-test`, '--network', 'none', '--read-only', '--cpus', OCR_CPUS, '--memory', OCR_MEMORY, '--tmpfs', '/tmp:size=16m', '--log-driver', 'none', '--user', 'reader'];
  const read = (file: string, model: string) => [...common, '-v', `${hostDir}:/work:ro`, '--entrypoint', '/usr/bin/timeout', READER_IMAGE, '-s', 'KILL', String(Math.round((SELF_TEST_LIMIT_MS - 10_000) / 1000)), '/usr/bin/tesseract', `/work/${file}`, 'stdout', '-l', model, '--psm', '7'];
  return {
    version: [...common, '--entrypoint', '/usr/bin/tesseract', READER_IMAGE, '--version'],
    hello: read('hello.pgm', 'eng'),
    hebrew: read('shalom.pgm', 'heb'),
  };
}

/**
 * The reader's table read back: for each picture of the run (1 for the first in its list), its lines, each the words
 * in order. A picture with no row has no text. Rows that are not the table's are passed over.
 */
export function readTsv(tsv: string): Map<number, string[]> {
  const pages = new Map<number, Map<string, string[]>>();
  for (const row of tsv.split('\n')) {
    const f = row.split('\t');
    if (f.length < 12 || f[0] !== '5') continue;
    const page = Number(f[1]);
    const text = f.slice(11).join('\t').trim();
    if (!Number.isInteger(page) || !text) continue;
    const line = `${f[2]}.${f[3]}.${f[4]}`;
    const lines = pages.get(page) ?? new Map<string, string[]>();
    lines.set(line, [...(lines.get(line) ?? []), text]);
    pages.set(page, lines);
  }
  const out = new Map<number, string[]>();
  for (const [page, lines] of pages) out.set(page, [...lines.values()].map((w) => w.join(' ')));
  return out;
}

/** A time as a subtitle file writes it: 01:02:03,045. */
export function srtTime(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(t / 3_600_000))}:${p(Math.floor(t / 60_000) % 60)}:${p(Math.floor(t / 1000) % 60)},${p(t % 1000, 3)}`;
}

/** A subtitle file of these subtitles, numbered from 1, in time order. */
export function srtOf(cues: { start: number; end: number; lines: string[] }[]): string {
  return cues
    .filter((c) => c.lines.length)
    .sort((a, b) => a.start - b.start)
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.lines.join('\n')}\n`)
    .join('\n');
}

/**
 * Core's own words for a step that failed: the step, its exit code, and the last 400 characters of what the tool said
 * (exit code 127 alone told nothing: 30 November 2026). Only what follows docker's "failed (N):" is the tool's: the
 * command line before it names the Mac's own folders and is never kept. Paths in what it said are put as "<a path>"
 * (a film's path names the owner's library), and the reader's "Page N : …" lines are left out.
 */
export function plainFailure(step: string, err: unknown): string {
  const e = String(err);
  if (/timed out/.test(e)) return `${step}: passed its limit`;
  if (/docker_not_found/.test(e)) return `${step}: docker was not found`;
  const m = /failed \((\d+)\):?([\s\S]*)$/.exec(e);
  const code = m?.[1];
  const said = (m?.[2] ?? '')
    .split(/\n| (?=Page \d+ :)/)
    .filter((l) => !/^\s*Page \d+ :/.test(l))
    .join(' ')
    .replace(/(?:\/(?:Volumes|data|disks|Users|config|work|tmp)\/|~\/)[^\s"':,)]*/g, '<a path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-400);
  const tail = said ? ` — it said: ${said}` : '';
  if (code === '137') return `${step}: ended at its limit (exit code 137)${tail}`;
  return code ? `${step}: exit code ${code}${tail}` : `${step}: it did not run`;
}

/**
 * A small picture of the word "Hello" in plain block letters (9 rows, drawn here, no font needed), black on white, as a
 * PGM file: the reader's self-test reads it back.
 */
export function helloPgm(scale = 6): Buffer {
  const G: Record<string, string[]> = {
    H: ['#...#', '#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#', '#...#'],
    e: ['.....', '.....', '.###.', '#...#', '#...#', '#####', '#....', '#...#', '.###.'],
    l: ['.##..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
    o: ['.....', '.....', '.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  };
  return pgmOf(Array.from({ length: 9 }, (_x, r) => [...'Hello'].map((c) => G[c][r]).join('..')), scale);
}

/**
 * A picture of the Hebrew word "שלום" for the self-test of the Hebrew model: the letters of a common sans-serif font at
 * 14 pixels, thresholded and kept here as rows (drawn here, no font needed), right to left as on a screen. Tesseract
 * 5.3.4's Hebrew model reads it back as "שלום" at every scale from 3 to 6 (tested where Tesseract is there).
 */
export function shalomPgm(scale = 4): Buffer {
  return pgmOf(
    [
      '...............##................',
      '...............##................',
      '######....###..######.###.###.##.',
      '###..##...###......##.###.##..##.',
      '###..##...###.....###..##.##..##.',
      '###..##...###.....##...####...##.',
      '###..##...###.....##...##....##..',
      '###..##...###....###...##....##..',
      '###..##...###....##....##...##...',
      '#######...###...###....######....',
    ],
    scale,
  );
}

/** Rows of '#' (ink) and '.' as a black-on-white PGM picture, each dot `scale` pixels, with a margin. */
function pgmOf(rows: string[], scale: number): Buffer {
  const pad = 4;
  const w = (rows[0].length + 2 * pad) * scale;
  const h = (rows.length + 2 * pad) * scale;
  const px = Buffer.alloc(w * h, 255);
  rows.forEach((row, r) => [...row].forEach((c, k) => {
    if (c !== '#') return;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) px[((r + pad) * scale + y) * w + (k + pad) * scale + x] = 0;
  }));
  return Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, 'ascii'), px]);
}

/** What the film's own stream said of the track's times, for the check and the report. */
export type FilmEvidence = {
  /** The start of the film's video and of the subtitle track, ms (null: not said). */
  videoStart: number | null;
  subStart: number | null;
  /** Packets of the film's track compared (in the windows looked at), the median and the worst difference, ms. */
  checked: number;
  medianMs: number | null;
  worstMs: number | null;
  /** Ours with no packet of the film near them, and the film's with none of ours. */
  oursAlone: number;
  filmAlone: number;
  /** The windows looked at, seconds of the film: [from, length]. */
  windows: [number, number][];
  /** Pairs [ours, the film's] in ms, the first few of each window. */
  sample: [number, number | null][];
};

/** The film's streams with their start times (header only: fast). */
export const filmStartsArgs = (video: string) => ['timeout', '-s', 'KILL', '30', 'ffprobe', '-v', 'error', '-show_entries', 'stream=index,codec_type,start_time', '-of', 'json', video];

/** The film's own packets of one track (by its index) in some windows of the film (seconds: from, length). */
export const filmPacketsArgs = (video: string, track: number, windows: [number, number][]) => [
  'timeout', '-s', 'KILL', '50', 'ffprobe', '-v', 'error', '-select_streams', String(track),
  '-read_intervals', windows.map(([a, d]) => `${Math.max(0, Math.floor(a))}%+${Math.ceil(d)}`).join(','),
  '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', video,
];

/** The windows to look at: around the first presentation, and around the middle one (a minute each). */
export function filmWindows(times: number[]): [number, number][] {
  const t = [...times].sort((a, b) => a - b);
  if (!t.length) return [];
  const first = Math.max(0, t[0] / 1000 - 5);
  const mid = Math.max(0, t[Math.floor(t.length / 2)] / 1000 - 5);
  return mid - first < 70 ? [[first, 70]] : [[first, 60], [mid, 60]];
}

/** The start times (ms) of the film's video and of one track, from `filmStartsArgs`' answer. */
export function filmStarts(json: string, track: number): { videoStart: number | null; subStart: number | null } {
  const streams = ((JSON.parse(json) as { streams?: { index?: number; codec_type?: string; start_time?: string }[] }).streams ?? []);
  const ms = (v?: string) => (v != null && Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) : null);
  return { videoStart: ms(streams.find((x) => x.codec_type === 'video')?.start_time), subStart: ms(streams.find((x) => x.index === track)?.start_time) };
}

/**
 * Our presentation times against the film's own packets of the same track, inside the windows looked at (a second
 * kept off each edge: ffprobe starts a window at the nearest point it can seek to). Each packet of the film is one
 * presentation (a display set). A difference over one frame is no match.
 */
export function filmCompare(ours: number[], packetText: string, windows: [number, number][]): Omit<FilmEvidence, 'videoStart' | 'subStart'> {
  const film = [...new Set(packetText.split('\n').map((l) => l.trim()).filter((l) => /^\d+(\.\d+)?$/.test(l)).map((l) => Math.round(Number(l) * 1000)))].sort((a, b) => a - b);
  const mine = [...new Set(ours)].sort((a, b) => a - b);
  const inner = (t: number) => windows.some(([a, d]) => t >= (a + 1) * 1000 && t <= (a + d - 1) * 1000);
  const near = (list: number[], t: number) => list.reduce<number | null>((best, x) => (best == null || Math.abs(x - t) < Math.abs(best - t) ? x : best), null);
  const FRAME = 50;
  const diffs: number[] = [];
  let filmAlone = 0;
  for (const f of film.filter(inner)) {
    const o = near(mine, f);
    if (o == null || Math.abs(o - f) > FRAME) filmAlone++;
    else diffs.push(o - f);
  }
  let oursAlone = 0;
  const sample: [number, number | null][] = [];
  for (const [a, d] of windows) {
    // Only where the film's own reading of this window reached: ffprobe reads a window from where it could seek, so it
    // may end before the window does, and ours after its last packet have nothing to be compared with (6 Dec 2026: two
    // such made a good reading fail). A shift still shows: every presentation inside is off.
    const read = film.filter((t) => t >= a * 1000 && t <= (a + d) * 1000);
    const lo = Math.max((a + 1) * 1000, (read[0] ?? Infinity) - FRAME);
    const hi = Math.min((a + d - 1) * 1000, (read[read.length - 1] ?? -Infinity) + FRAME);
    const here = mine.filter((t) => t >= lo && t <= hi);
    for (const o of here) {
      const f = near(film, o);
      if (f == null || Math.abs(f - o) > FRAME) oursAlone++;
    }
    for (const o of here.slice(0, 8)) sample.push([o, near(film, o)]);
  }
  const sorted = [...diffs].sort((x, y) => x - y);
  return {
    checked: diffs.length + filmAlone,
    medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    worstMs: sorted.length ? Math.max(...sorted.map(Math.abs)) : null,
    oursAlone,
    filmAlone,
    windows,
    sample,
  };
}

/** Null when our times agree with the film's own stream (or nothing could be compared); else Core's words. */
export function filmVerdict(f: Omit<FilmEvidence, 'videoStart' | 'subStart'>): string | null {
  if (f.checked < 3) return null;
  const off = f.oursAlone + f.filmAlone;
  if (off > Math.max(1, f.checked / 10)) {
    const s = (n: number | null) => (n == null ? '?' : `${(n / 1000).toFixed(3)} s`);
    return `in the film's own track, ${f.filmAlone} of ${f.checked} presentations have none of ours within a frame, and ${f.oursAlone} of ours have none of the film's (ours ${s(f.sample[0]?.[0] ?? null)}, the film's nearest ${s(f.sample[0]?.[1] ?? null)})`;
  }
  return null;
}
