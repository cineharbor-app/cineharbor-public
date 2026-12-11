/**
 * A trial for one title: which way of writing a Hebrew subtitle line does the TV show with its punctuation at the
 * correct end? Core writes four EXTRA subtitle files beside the video, each a copy of the title's Hebrew file
 * written one way; the owner switches between them on the TV and says which looks right; one tap removes them.
 * No existing file is changed. Here: the four ways (plain text in, plain text out), the files' names, the stored
 * record and the whole-file writer. The routes are in routes/rtltrial.ts (docs/STATE-MACHINES.md 9.21).
 */
import fs from 'node:fs';
import path from 'node:path';

export const TRIAL_KEY = 'subtitles.rtlTrial';
/** A trial left on the disk this long is said in State now: nobody is finishing it. */
export const TRIAL_OLD_MS = 14 * 24 * 3600_000;
/** A source file larger than this is not a subtitle file anybody wrote by hand or by a translator. */
export const TRIAL_MAX_BYTES = 5 * 1024 * 1024;

export type Variant = 'A' | 'B' | 'C' | 'D';
export const VARIANTS: { letter: Variant; way: 'wrap' | 'isolate' | 'moved' | 'plain' }[] = [
  { letter: 'A', way: 'wrap' },
  { letter: 'B', way: 'isolate' },
  { letter: 'C', way: 'moved' },
  { letter: 'D', way: 'plain' },
];

/** Hebrew text lines of one variant: how many came out different from the source, how many the same; `mixed` (the moved way): left because they begin or end in another script or a number. */
export interface Counts {
  changed: number;
  left: number;
  mixed?: number;
}

export interface TrialRecord {
  /** A film only: how Plex pairs a labelled file with one video among many in a season's folder is not known. */
  kind: 'movie';
  id: number;
  at: number;
  /** `writing`: the files are being written (or a restart cut it); `written`: all four are there. */
  state: 'writing' | 'written';
  /** The film's folder when the files were written, as the engines see it (absent in a record nobody wrote here). */
  folder?: string;
  /** The files, as the engines see their paths (the Mac's path is worked out at each use: a disk can come back under another name). */
  files: string[];
  counts: Partial<Record<Variant, Counts>>;
}

// Every mark that steers direction: the two plain marks, the Arabic one, the embeddings and the isolates.
export const MARKS = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
const HEBREW_LETTER = /[\u05D0-\u05EA\uFB1D-\uFB4F]/;
const BOM = '\uFEFF';
const TIME_LINE = /^\uFEFF?\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->/;
// Tags a line may open or close with: a position block like {\an8}, and <i>, <b>, <u>, <s>, <font ...>. A tag is at
// most 200 characters inside: a "<" that nothing closes costs no more than that to look at.
const TAG = '(?:\\{\\\\[^}]{0,200}\\}|<\\/?(?:i|b|u|s|font)\\b[^>]{0,200}>)';
export const LEAD_TAGS = new RegExp(`^${TAG}+`, 'i');
const ONE_TAG = new RegExp(`^${TAG}$`, 'i');
const ANY_TAG = new RegExp(TAG, 'gi');
/**
 * Where the closing tags at the end of a line begin (its length when it ends in none); walked from the end, tag by
 * tag. Spaces after or between them belong to them ("</i> "): a translator's stray space does not hide a closing tag.
 */
export function trailTagsFrom(s: string): number {
  let end = s.length;
  for (;;) {
    let at = end;
    while (at > 0 && /\s/.test(s[at - 1])) at--;
    const last = s[at - 1];
    const open = last === '>' ? s.lastIndexOf('<', at - 1) : last === '}' ? s.lastIndexOf('{', at - 1) : -1;
    if (open < 0 || at - open > 210 || !ONE_TAG.test(s.slice(open, at))) return end;
    end = open;
  }
}
// The marks that end or open a line and belong to no word: they are what a left-to-right player draws at the wrong end.
// Not here: the Hebrew marks inside initials and names (U+05F3, U+05F4, U+05BE), which read right to left by themselves.
const EDGE = '.,!?:;\u2026\\-\u2013\u2014"\'\u201C\u201D\u2018\u2019\u201E\u00AB\u00BB()\\[\\]\u266A\u266B*';
const LEAD_RUN = new RegExp(`^[${EDGE}][${EDGE}\\s]*`);
const EDGE_OR_SPACE = new RegExp(`[${EDGE}\\s]`);
/** Where the run of edge marks (and the spaces between them) that ends a line begins; walked from the end. */
function trailRunFrom(s: string): number {
  let from = s.length;
  while (from > 0 && EDGE_OR_SPACE.test(s[from - 1])) from--;
  return from;
}
// A bracket is drawn mirrored in a right-to-left line; moved to the other end of a left-to-right one, it must be turned.
const MIRROR: Record<string, string> = { '(': ')', ')': '(', '[': ']', ']': '[', '\u00AB': '\u00BB', '\u00BB': '\u00AB' };
const mirrored = (run: string) => [...run].reverse().map((c) => MIRROR[c] ?? c).join('');
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

/**
 * The moved way, for the text of one Hebrew line (tags and outer spaces already taken off): the run of marks that
 * ends the line goes to its start and the run that opens it (the dash of a dialogue line, an opening quote) goes to
 * its end, each mirrored (the last mark first, a bracket turned), so that a player laying the line out from left to
 * right draws them where a right-to-left line has them. Null: left alone because the line begins or ends in another
 * script, or begins with a number (such a line is drawn in the wrong order whatever is moved). The letters of a tag
 * inside the line are not the line's letters.
 */
function moved(text: string): string | null {
  const lead = LEAD_RUN.exec(text)?.[0] ?? '';
  const rest = text.slice(lead.length);
  const cut = trailRunFrom(rest);
  const middle = rest.slice(0, cut);
  const trail = rest.slice(cut);
  const words = middle.replace(ANY_TAG, '');
  const letters = words.match(/\p{L}/gu) ?? [];
  const hebrew = (c: string | undefined) => !!c && RTL_LETTER.test(c);
  if (!hebrew(letters[0]) || !hebrew(letters.at(-1)) || /^\s*\p{N}/u.test(words)) return null;
  return `${mirrored(trail)}${middle}${mirrored(lead)}`;
}

/** One text line of a cue, written one way. `mixed`: a Hebrew line the moved way left alone on purpose. */
function writeLine(line: string, v: Variant, edit?: (clean: string) => string): { text: string; hebrew: boolean; mixed: boolean } {
  let clean = line.replace(MARKS, '');
  if (edit && clean.trim()) clean = edit(clean);
  if (!HEBREW_LETTER.test(clean)) return { text: clean, hebrew: false, mixed: false };
  if (v === 'D') return { text: clean, hebrew: true, mixed: false };
  const open = LEAD_TAGS.exec(clean)?.[0] ?? '';
  const closeFrom = Math.max(open.length, trailTagsFrom(clean));
  const close = clean.slice(closeFrom);
  const inner = clean.slice(open.length, closeFrom);
  if (v === 'A') return { text: `${open}\u202B${inner}\u202C${close}`, hebrew: true, mixed: false };
  if (v === 'B') return { text: `${open}\u2067${inner}\u2069${close}`, hebrew: true, mixed: false };
  const core = inner.trim();
  const at = inner.indexOf(core);
  const m = moved(core);
  return { text: m == null ? clean : `${open}${inner.slice(0, at)}${m}${inner.slice(at + core.length)}${close}`, hebrew: true, mixed: m == null };
}

const LINE_END = /(\r\n|\n|\r)/;
const NUMBER_LINE = /^(\s*)(\d+)(\s*)$/;

/**
 * The text of an .srt file written one way. Only the text lines of cues are looked at. A cue is a time line and
 * every line after it up to the next time line, without the empty lines and without the next cue's number (the last
 * line before the next time line, when it is only digits): so a line after an empty line inside a cue is still that
 * cue's line. Cue numbers, time lines, empty lines, a byte-order mark and every line end stay as they are. Direction
 * marks are taken out of every text line first; after that only a line with a Hebrew letter changes. A line that
 * held only marks is dropped with its line end (left empty it would end the cue for a player), unless the cue would
 * then have no line at all: such a cue is left exactly as it was. `edit`: called once for each text line of a cue
 * that holds anything once its marks are out, in the file's order, with that line (marks out); what it gives is the
 * line's text from there on (the punctuation of a file made for left-to-right players, engines/unflip.ts).
 */
export function writeVariant(srt: string, variant: Variant, edit?: (clean: string) => string): { text: string; counts: Counts } {
  const counts: Counts = variant === 'C' ? { changed: 0, left: 0, mixed: 0 } : { changed: 0, left: 0 };
  // Lines at the even places, their line ends at the odd ones.
  const parts: (string | null)[] = srt.split(LINE_END);
  const lines = (parts.length + 1) / 2;
  const line = (k: number) => parts[2 * k] as string;
  const times: number[] = [];
  for (let k = 0; k < lines; k++) if (TIME_LINE.test(line(k))) times.push(k);
  times.forEach((t, c) => {
    let to = times[c + 1] ?? lines;
    if (c + 1 < times.length) {
      // The next cue's number: the last line with anything on it before the next time line, when it is only digits.
      let k = to - 1;
      while (k > t && !line(k).trim()) k--;
      if (k > t && NUMBER_LINE.test(line(k).replace(BOM, ''))) to = k;
    }
    const text: number[] = [];
    for (let k = t + 1; k < to; k++) if (line(k).trim()) text.push(k);
    const outs = text.map((k) => writeLine(line(k), variant, edit));
    if (!outs.some((o) => o.text.trim())) return;
    outs.forEach((out, i) => {
      const k = text[i];
      if (out.hebrew) {
        // Counted against the line as it stood in the title's own file.
        if (out.text === line(k)) counts.left++;
        else counts.changed++;
        if (out.mixed) counts.mixed = (counts.mixed ?? 0) + 1;
      }
      if (out.text.trim()) {
        parts[2 * k] = out.text;
        return;
      }
      // Dropped with the line end after it; the last line of the file, with the nearest line end before it.
      parts[2 * k] = null;
      let e = 2 * k + 1 < parts.length ? 2 * k + 1 : 2 * k - 1;
      while (e > 0 && parts[e] == null) e -= 2;
      if (e > 0) parts[e] = null;
    });
  });
  return { text: parts.filter((p) => p != null).join(''), counts };
}

const two = (n: number) => String(n).padStart(2, '0');
/**
 * The file with its trial's letter in it, always (Plex's list may show four Hebrew subtitles with one name). With
 * room before the earliest line: one cue added at the file's start, numbered 1, from 0 until half a second before
 * that line, 5 seconds at most, and every cue number after it one more (in a file that numbers its cues; one that
 * does not gets the cue without a number, and nothing else changes). With no room (the earliest line comes within
 * a second and a half): the letter stands on a line of its own above the text of that earliest cue. "Earliest" is by
 * the time lines, wherever the cue stands in the file. A file with no cue is given back as it is.
 */
export function withLabel(srt: string, letter: Variant): string {
  const bom = srt.startsWith(BOM) ? BOM : '';
  const parts = srt.slice(bom.length).split(LINE_END);
  const eol = parts[1] ?? '\n';
  let first: { at: number; ms: number } | null = null;
  const timeLines: number[] = [];
  for (let at = 0; at < parts.length; at += 2) {
    const m = TIME_LINE.exec(parts[at]);
    if (!m) continue;
    timeLines.push(at);
    const ms = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, '0'));
    if (!first || ms < first.ms) first = { at, ms };
  }
  if (!first) return srt;
  if (first.ms < 1500) {
    // After the time line and its line end (a time line that ends the file gets a line end first).
    if (first.at + 1 < parts.length) parts.splice(first.at + 2, 0, letter, parts[first.at + 1]);
    else parts.push(eol, letter);
    return `${bom}${parts.join('')}`;
  }
  // Cue numbers are raised only in a file that numbers its cues: one whose first time line has a number right before
  // it. In a file with no numbers a line of digits before a time line is a line of text ("1999"), and the letter cue
  // gets no number either.
  const numbered = timeLines[0] >= 2 && NUMBER_LINE.test(parts[timeLines[0] - 2]);
  if (numbered)
    for (const at of timeLines) {
      const n = at >= 2 ? NUMBER_LINE.exec(parts[at - 2]) : null;
      if (n) parts[at - 2] = `${n[1]}${Number(n[2]) + 1}${n[3]}`;
    }
  const end = Math.min(5000, first.ms - 500);
  return `${bom}${numbered ? `1${eol}` : ''}00:00:00,000 --> 00:00:${two(Math.floor(end / 1000))},${String(end % 1000).padStart(3, '0')}${eol}${letter}${eol}${eol}${parts.join('')}`;
}

/** The longest line a subtitle file may have, and the most cues: anything past these is not a film's subtitle file. */
export const MAX_LINE_CHARS = 2000;
export const MAX_CUES = 20_000;
/**
 * A file the trial does not take: a line longer than 2,000 characters, more than 20,000 cues, or line ends of a
 * carriage return alone (an old form the ways were not written for). Looked at before any way is written, so the
 * work on a file is bounded.
 */
export function oddFile(srt: string): boolean {
  if (/\r(?!\n)/.test(srt)) return true;
  let cues = 0;
  for (const l of srt.split('\n')) {
    if (l.length - (l.endsWith('\r') ? 1 : 0) > MAX_LINE_CHARS) return true;
    if (TIME_LINE.test(l) && ++cues > MAX_CUES) return true;
  }
  return false;
}

/** The bytes as UTF-8 text, a byte-order mark kept; null when they are not UTF-8 (an older encoding is never guessed). */
export function decodeStrict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

const wayOf = (v: Variant) => VARIANTS.find((x) => x.letter === v)!.way;
/** The part of the name that tells the files apart, e.g. `trial-A-wrap`. */
export const trialLabel = (v: Variant) => `trial-${v}-${wayOf(v)}`;
/**
 * `<video>.trial-A-wrap.he.srt`: the language is the last part before `.srt`, where Plex's documented naming looks
 * for it; the label stands before it.
 */
export const trialFileName = (videoFile: string, v: Variant) => `${path.basename(videoFile, path.extname(videoFile))}.${trialLabel(v)}.he.srt`;
const TRIAL_NAME = new RegExp(`\\.trial-(?:${VARIANTS.map((v) => `${v.letter}-${v.way}`).join('|')})\\.he\\.srt$`);
/** A file name of this trial. Everything else that walks a folder of subtitles leaves such a file alone. */
export const isTrialName = (name: string) => TRIAL_NAME.test(name);

/** The stored record, or null (also when what is stored is not a record). */
export function readTrial(store: { get<T>(key: string): T | null }): TrialRecord | null {
  const r = store.get<TrialRecord>(TRIAL_KEY);
  if (!r || typeof r !== 'object' || r.kind !== 'movie' || typeof r.id !== 'number' || !Array.isArray(r.files)) return null;
  return { ...r, folder: typeof r.folder === 'string' ? r.folder : undefined, files: r.files.filter((f) => typeof f === 'string'), counts: r.counts && typeof r.counts === 'object' ? r.counts : {} };
}

/** The temporary name a file is written under, in its own folder (a restart between the write and the rename leaves it). */
export const tempNameOf = (file: string) => path.join(path.dirname(file), `.${path.basename(file)}.cineharbor-tmp`);

/**
 * Writes a file whole: a temporary file in the same folder, then a rename over the name. A folder that is not there
 * is never made (the caller has asked whether the disk is there); a temporary file is not left behind.
 */
export function writeWhole(file: string, text: string): void {
  const tmp = tempNameOf(file);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
