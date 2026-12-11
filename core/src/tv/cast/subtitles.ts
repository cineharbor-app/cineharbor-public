/**
 * The Hebrew subtitle file (`.srt`, as the subtitles' engine writes it beside the film) as the WebVTT track a Cast
 * device shows: "WEBVTT", the cues with dots for the commas of their times, each Hebrew line held right to left by a
 * right-to-left mark at each end (`rtlLine`), and tags of other players' styles (`{\an8}`) dropped. An arrow "-->"
 * inside a line is written "\u2192": a WebVTT reader would take it for the times of a cue. `shiftSec`: where the
 * device's 0 is in the film (0 since cast-offset: the device is told the film's own position, also by HLS); every time
 * moves back by it, and a cue wholly before it goes. A file made for left-to-right players (its end punctuation
 * stored at the start of each line, engines/unflip.ts) has its punctuation moved where a right-to-left line has it
 * first, by the same judgement of the whole file as the marks' rule, so even a file the library pass has not reached
 * (or one with the marks taken out) is right on the device.
 */
import { unflipAll } from '../../engines/unflip.ts';

const TIME = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/;
const toMs = (t: string): number | null => {
  const m = TIME.exec(t.trim());
  return m ? ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, '0')) : null;
};
const fmt = (ms: number) => {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};

/** A letter of a right-to-left script (Hebrew, Arabic and the like). */
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
/** The embedding and override marks other players read, which a Cast receiver drops or ignores. */
const EMBEDDING = /[\u202A-\u202E]/g;
/** Direction marks at a line's ends (the marks' own and a site's): taken off before its punctuation is judged; one inside a line stays. */
const EDGE_MARKS = /^[\u200E\u200F\u061C\u2066-\u2069]+|[\u200E\u200F\u061C\u2066-\u2069]+$/g;

/**
 * One line of a cue as a Cast receiver draws it right: the embedding marks taken off, and a line with a Hebrew (or
 * other right-to-left) letter held between two right-to-left marks (U+200F), which hold under any way of drawing
 * mixed text, so a final "." or "?" and a leading "-" or "..." stay on the side they belong. The owner's Google TV
 * Streamer drew "הכונן הקשיח נעלם." with its period at the right end. The `.srt` on disk is never touched.
 */
function rtlLine(line: string): string {
  const bare = line.replace(EMBEDDING, '').replace(/^\u200F+|\u200F+$/g, '');
  return RTL_LETTER.test(bare) ? `\u200F${bare}\u200F` : bare;
}

export function srtToVtt(srt: string, shiftSec: number): string | null {
  const text = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const shift = Math.round(Math.max(0, shiftSec) * 1000);
  const kept: { from: number; to: number; body: string[] }[] = [];
  let seen = 0;
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l, i) => !(i === 0 && /^\d+$/.test(l.trim())));
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const [a, b] = lines[at].split('-->');
    const from = toMs(a);
    const to = toMs(b.trim().split(/\s+/)[0] ?? '');
    if (from === null || to === null) continue;
    seen++;
    const body = lines
      .slice(at + 1)
      .map((l) => l.replace(/\{\\[^}]*\}/g, '').replace(/-->/g, '\u2192').replace(EMBEDDING, '').replace(EDGE_MARKS, ''))
      .filter((l) => l.trim() !== '');
    if (!body.length) continue;
    kept.push({ from, to, body });
  }
  if (!seen) return null;
  // The whole file is judged at once, the cues before the device's 0 too: only a file flipped as a whole has its
  // lines' punctuation moved, wherever the film resumes.
  const all = unflipAll(kept.flatMap((c) => c.body)).lines;
  let n = 0;
  const cues: string[] = [];
  for (const c of kept) {
    const body = c.body.map(() => all[n++]);
    if (c.to > shift) cues.push(`${fmt(Math.max(0, c.from - shift))} --> ${fmt(c.to - shift)}\n${body.map(rtlLine).join('\n')}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
