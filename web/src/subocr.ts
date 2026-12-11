/**
 * The subtitles window's rules for reading a film's built-in English picture subtitles as text (Core: routes/subocr.ts,
 * docs 9.27). Plain: no React, so the tests run them (core/test/ocrwindow.test.ts). Each answer is a list of
 * language-file keys with their values, joined in order.
 */
import type { OcrStatus } from './api.ts';

type Part = { key: string; values?: Record<string, unknown> };

export interface ReadingBlock {
  parts: Part[];
  /** A second, quieter line under the first. */
  more?: Part[];
  tone: 'muted' | 'amber' | 'green' | 'red';
  /** The button under it: begin a reading, begin it again after a failure, or read again what an older reader read. */
  button?: 'start' | 'again' | 'readAgain';
  /** The English file made can be kept (a link). */
  file?: boolean;
  /** The same file is beside the film too (said under the link); not when a file of that name was there already. */
  beside?: boolean;
  /** A link to the subtitle settings (the Gemini key). */
  settings?: boolean;
  /** Core's own words, for "Details". */
  raw?: string | null;
}

const LIVE = ['waiting', 'extract', 'ocr', 'clean', 'ready'];

/**
 * Whether a translation's failure is shown in the window. One about the pictures (the English subtitles are images, the
 * sites had no English text, the reading failed or was stopped) never stands beside the reading's own lines: the offer,
 * the card or the reading's end say what is true now. Nothing is shown in red while the card stands for a translation.
 */
export function translationErrorShown(code: string | null | undefined, s: OcrStatus | null, cardActive: boolean): boolean {
  if (cardActive) return false;
  const aboutPictures = /^(image_|source_is_image$|ocr_)/.test(code ?? '');
  const readingSays = !!s && s.available && (s.state !== 'none' || !!s.pictures);
  return !(aboutPictures && readingSays);
}

/** A translation's end that is no failure to show in red: its reading was stopped by the owner. */
export const quietEnd = (job: { status: string; message: string } | null | undefined) => job?.status === 'failed' && job.message === 'ocr_stopped';

export interface ReadingCard {
  /** The step's number (of 4) and name, and its percent for the bar (0 until known: a line then says why). */
  n: number;
  step: 'wait' | 'extract' | 'read' | 'clean' | 'translate';
  percent: number;
  /** The lines under the bar, each a list of parts: why it stands, the estimate, since when, what follows. */
  lines: Part[][];
  tone: 'muted' | 'amber';
  /** "Stop reading" is offered (not once the translation runs: that has its own way). */
  canStop: boolean;
  /** The film's Hebrew pictures are read: three steps, no translation after them. */
  he?: boolean;
}

/**
 * The window's card while a reading runs, and while the translation it asked runs after it: the step, a percent for
 * every phase, and lines that say why the bar stands when it stands, since when, and about how long is left. Null
 * when nothing runs. `fmt` writes a time of day and a length of time in the page's language.
 */
export function readingCard(s: OcrStatus | null, now: number, fmt: { time: (ms: number) => string; dur: (ms: number) => string }): ReadingCard | null {
  if (!s || !s.available || !s.step) return null;
  if (!(readingLive(s) || (s.state === 'handed' && s.step === 'translate'))) return null;
  const step = s.step;
  const n = { wait: 1, extract: 1, read: 2, clean: 3, translate: 4 }[step];
  const percent = Math.max(0, Math.min(100, Math.round(s.stepPercent ?? 0)));
  const ran = (from: number | null | undefined): Part[] => (from ? [{ key: 'subs.ocr.card.ran', values: { start: fmt.time(from), ran: fmt.dur(Math.max(0, now - from)) } }] : []);
  const he = s.lang === 'he';
  const then: Part[] = [{ key: he ? 'subs.ocr.card.thenHe' : 'subs.ocr.card.then' }];
  const lines: Part[][] = [];
  let tone: ReadingCard['tone'] = 'muted';
  if (s.held) {
    lines.push([{ key: `subs.ocr.held.${s.held}` }]);
    if (s.heldSince) lines.push([{ key: 'subs.ocr.card.waitingSince', values: { start: fmt.time(s.heldSince), ran: fmt.dur(Math.max(0, now - s.heldSince)) } }]);
    if (s.held !== 'turn') tone = 'amber';
  } else if (step === 'wait') {
    lines.push([{ key: 'subs.ocr.card.starting' }], ran(s.since));
  } else if (step === 'extract' || step === 'read') {
    lines.push(s.etaMs != null ? [{ key: 'subs.ocr.card.eta', values: { left: fmt.dur(s.etaMs) } }] : [{ key: step === 'extract' ? 'subs.ocr.card.etaUnknown' : 'subs.ocr.card.etaSoon' }], ran(s.since));
  } else if (step === 'clean') {
    lines.push([{ key: 'subs.ocr.card.cleanNote' }]);
  } else {
    lines.push([{ key: s.translation === 'running' ? 'subs.ocr.card.translating' : 'subs.ocr.card.engineWait' }], ran(s.since));
  }
  if (step !== 'translate') lines.push(then);
  return { n, step, percent, lines: lines.filter((l) => l.length), tone, canStop: step !== 'translate', ...(he ? { he } : {}) };
}
export const readingLive = (s: OcrStatus | null) => !!s && LIVE.includes(s.state);

/** The failures the window has a sentence for; any other is said plainly. */
const FAILED = ['hebrew_present', 'self_check', 'reader_broken', 'stopped', 'no_video', 'english_present', 'no_picture_track', 'no_pictures', 'step_failed', 'reader_unavailable', 'too_long', 'nothing_read', 'cut_too_often', 'waited_too_long'];

/** What the window says of a reading of the film's Hebrew pictures (9.27 K20). */
function hebrewBlock(s: OcrStatus): ReadingBlock | null {
  const then: Part[] = [{ key: 'subs.ocr.card.thenHe' }];
  if (readingLive(s)) {
    if (s.held) return { parts: [{ key: `subs.ocr.held.${s.held}` }], more: then, tone: s.held === 'disk' ? 'amber' : 'muted' };
    return { parts: [{ key: 'subs.ocr.readingHe', values: { p: s.percent ?? 0 } }], more: then, tone: 'muted' };
  }
  if (s.state === 'handed') return s.handed === 'file_there' ? { parts: [{ key: 'subs.ocr.doneNotBesideHe' }], tone: 'amber' } : { parts: [{ key: 'subs.ocr.doneHe', values: { n: s.lines ?? 0 } }], tone: 'green' };
  if (s.state === 'failed') {
    const code = ['no_picture_track', 'no_pictures'].includes(s.reason ?? '') ? 'noHebrewPictures' : FAILED.includes(s.reason ?? '') && s.reason !== 'english_present' ? s.reason! : 'other';
    return { parts: [{ key: `subs.ocr.failed.${code}` }], tone: code === 'stopped' ? 'muted' : 'red', raw: s.words };
  }
  return null;
}

/**
 * What the window says of a reading. Nothing asked: the offer, only when the English subtitles inside the video are known
 * to be pictures and Hebrew is missing. While it runs: how far, or why it waits; that the translation follows by itself.
 * At the end: what came of it, and the English file to keep; a failure says what happened and what to do next.
 */
export function readingBlock(s: OcrStatus | null, o: { hebrewMissing: boolean }): ReadingBlock | null {
  if (!s || !s.available) return null;
  if (s.state === 'none') return s.pictures && o.hebrewMissing ? { parts: [{ key: 'subs.ocr.offer' }], tone: 'muted', button: 'start' } : null;
  // The film's Hebrew pictures, read for an offline copy: said as such, with no English, no translation, and no button
  // (a tap reads the English pictures; the copy asks again by itself).
  if (s.lang === 'he') return hebrewBlock(s);
  if (readingLive(s)) {
    const then: Part[] = [{ key: 'subs.ocr.then' }];
    if (s.held && s.held !== 'turn') return { parts: [{ key: `subs.ocr.held.${s.held}` }], more: then, tone: s.held === 'disk' ? 'amber' : 'muted' };
    if (s.held === 'turn') return { parts: [{ key: 'subs.ocr.held.turn' }], more: then, tone: 'muted' };
    const p = s.percent ?? 0;
    return { parts: [{ key: s.state === 'waiting' || s.state === 'extract' ? 'subs.ocr.starting' : 'subs.ocr.reading', values: { p } }], more: then, tone: 'muted' };
  }
  if (s.state === 'handed') {
    // Read, but not written beside the film (a file of that name is there): the read file is kept, nothing translated.
    // After a reading, it can always be read again (its file deleted, another one put there: 30 November 2026); Core
    // refuses at the tap, with its own sentence, while an English file it did not write is beside the film.
    if (s.handed === 'file_there') return { parts: [{ key: 'subs.ocr.doneNotBeside' }], tone: 'amber', file: s.file, beside: false, button: 'readAgain' };
    const n = s.lines ?? 0;
    const head: Part = { key: 'subs.ocr.done', values: { n } };
    const what = s.handed === 'no_key' ? 'subs.ocr.doneNoKey' : s.handed === 'hebrew_present' ? 'subs.ocr.doneHebrew' : s.handed === 'hebrew_kept' ? 'subs.ocr.doneHebrewKept' : s.handed === 'in_line' ? 'subs.ocr.doneInLine' : 'subs.ocr.doneAsked';
    // Read by an older reader (it could read a film's subtitles out of step): said, and offered again.
    if (s.older) return { parts: [{ key: 'subs.ocr.older' }], tone: 'amber', file: s.file, beside: true, button: 'readAgain' };
    // A translation asked later made the Hebrew there: the reading's own "the translation has started" is no longer true.
    if (s.later) return { parts: [{ key: 'subs.ocr.doneEarlier', values: { n } }], tone: 'muted', button: 'readAgain' };
    // "A Hebrew file is there, so nothing was translated" is no longer true once that file is gone (deleted to translate):
    // only what was read is said (30 November 2026).
    if ((s.handed === 'hebrew_kept' || s.handed === 'hebrew_present') && o.hebrewMissing) return { parts: [head], tone: 'green', file: s.file, beside: true, button: 'readAgain' };
    return { parts: [head, { key: what }], tone: 'green', file: s.file, beside: true, settings: s.handed === 'no_key', button: 'readAgain' };
  }
  if (s.state === 'failed') {
    const code = FAILED.includes(s.reason ?? '') ? s.reason! : 'other';
    // Stopped by the owner: said quietly, and it can be begun again.
    if (code === 'stopped') return { parts: [{ key: 'subs.ocr.failed.stopped' }], tone: 'muted', button: 'start' };
    // Asked again only where another try can help (never when an English file is there, or there is nothing to read).
    const again = !['english_present', 'no_picture_track', 'no_pictures', 'nothing_read', 'reader_broken'].includes(code);
    return { parts: [{ key: `subs.ocr.failed.${code}` }], tone: 'red', button: again ? 'again' : undefined, raw: s.words };
  }
  return null;
}

/**
 * The other English picture tracks of the film, for "Read this track instead" (a film can carry several: one for the
 * deaf, one from another edition, a commentary without its name). Each with what tells it apart. None when there is one.
 */
export function otherTracks(s: OcrStatus | null): { index: number; parts: Part[] }[] {
  const list = s?.tracks ?? [];
  if (list.length < 2 || !s || !['handed', 'failed'].includes(s.state)) return [];
  return list
    .map((t, i) => ({ t, n: i + 1 }))
    .filter(({ t }) => t.index !== s.track)
    .map(({ t, n }) => ({
      index: t.index,
      parts: [
        { key: 'subs.ocr.readTrack', values: { n, of: list.length } },
        ...(t.title ? [{ key: 'subs.ocr.trackTitle', values: { title: `\u2068${t.title}\u2069` } }] : t.deaf ? [{ key: 'subs.ocr.trackDeaf' }] : []),
        ...(t.frames != null ? [{ key: 'subs.ocr.trackFrames', values: { n: Math.round(t.frames / 2) } }] : []),
      ],
    }));
}
