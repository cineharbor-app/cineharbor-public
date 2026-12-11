/**
 * Hebrew subtitle files made for players that lay every line out from left to right (docs/STATE-MACHINES.md 9.22).
 *
 * Many Hebrew `.srt` files from subtitle sites are written "flipped": the full stop, question mark or comma that ends
 * a sentence is stored at the line's START (".שלום לך", "?מה שלומך"), and a dialogue dash at its END ("שלום -"), so
 * that a player drawing the line from left to right shows them at the left, where a Hebrew reader expects the end.
 * Once the line is drawn right to left (the marks of 9.8, or a Cast receiver that knows Hebrew), the stored mark shows
 * at the wrong end. Here: telling a flipped FILE from a right one, and moving a line's marks to where they belong, and
 * back exactly. Plain text in, plain text out; lines come with their direction marks already taken out.
 */
import { createHash } from 'node:crypto';
import { LEAD_TAGS, trailTagsFrom } from './rtltrial.ts';

const HEBREW_LETTER = /[א-תיִ-ﭏ]/;
/** The marks that end a sentence: . , ! ? : ; and the one-character ellipsis. Runs of them ("...", "?!") move as one. */
const END_CHARS = '.,!?:;…';
const LEAD_END = new RegExp(`^[${END_CHARS}]+`);
const TRAIL_END = new RegExp(`[${END_CHARS}]+$`);
const IS_END = new RegExp(`[${END_CHARS}]`);
/** What a moved text may end with: a letter, a digit or a closing quote (a bracket is drawn mirrored: left alone). */
const WORD_END = /[\p{L}\p{N}"'׳״”’]$/u;

/**
 * `p`: the end marks moved from the start to the end. `d`: the dialogue dash from the end to the start. `b`: both.
 * `e`: a dialogue dash after the sentence's own end mark and a space ("שלום. -") moved to the start; `g`: the same
 * dash glued to the mark ("שלום.-"). `e` and `g` are judged line by line, in any file (`dashAfterEnd`).
 */
export type FlipOp = 'p' | 'd' | 'b' | 'e' | 'g';

/** A line cut into its opening tags and spaces, its words, and its closing spaces and tags (as the marks' rule cuts it). */
function cut(line: string): { head: string; core: string; tail: string } {
  const open = LEAD_TAGS.exec(line)?.[0] ?? '';
  const closeFrom = Math.max(open.length, trailTagsFrom(line));
  const inner = line.slice(open.length, closeFrom);
  const core = inner.trim();
  const at = core ? inner.indexOf(core) : inner.length;
  return { head: line.slice(0, open.length + at), core, tail: line.slice(open.length + at + core.length) };
}

/**
 * Where a Hebrew line's end marks stand, as a witness of how the file was written: `start` (it opens with ONE of
 * . , ! ? : ; and ends with none), `end` (it ends with one), or null (an ellipsis or a run of marks at its start, none at
 * either end, no Hebrew letter, or a number like ".5" at its start). A dash at either end is no witness.
 */
export function endMarkAt(line: string): 'start' | 'end' | null {
  const { core } = cut(line);
  if (!HEBREW_LETTER.test(core)) return null;
  const c = core.replace(/^-\s*/, '').replace(/\s+-$/, '');
  if (IS_END.test(c.slice(-1))) return 'end';
  // Only ONE mark that ends a sentence is a witness: a right file opens its continued sentences with "..." or "…".
  const lead = LEAD_END.exec(c)?.[0];
  if (lead && lead.length === 1 && lead !== '\u2026' && !/^\s*\p{N}/u.test(c.slice(1))) return 'start';
  return null;
}

/**
 * A file is flipped when more of its Hebrew lines open with a single end mark than end with one (at least two such
 * lines). A right file opens its continued sentences with "..." or "…", and may leave out most final stops (songs,
 * lines for the hard of hearing, speech cut off with " -"): none of those is a witness, so it is not taken for flipped.
 */
export function fileFlipped(lines: string[]): boolean {
  let start = 0;
  let end = 0;
  for (const l of lines) {
    const at = endMarkAt(l);
    if (at === 'start') start++;
    else if (at === 'end') end++;
  }
  return start >= 2 && start > end;
}

/**
 * One line of a flipped file as a right-to-left line has it: a run of end marks that opens the words goes to their
 * end (".שלום לך" → "שלום לך."), and a dialogue dash after a space at their end goes to their start, with its space
 * after it ("שלום -" → "- שלום"). Tags and spaces around the words stay where they are. Null: the line is left as it
 * is — no Hebrew letter, the words do not begin with a Hebrew letter after the marks (a number such as ".5", a time,
 * another script, a tag), they do not end with a letter, a digit or a closing quote, or they already begin with a dash.
 * `undoFlip` with the same op gives the line back exactly.
 */
export function unflipLine(line: string): { text: string; op: FlipOp } | null {
  const { head, core, tail } = cut(line);
  if (!HEBREW_LETTER.test(core) || core.startsWith('-')) return null;
  let words = core;
  const dash = words.length > 2 && words.endsWith(' -');
  if (dash) words = words.slice(0, -2);
  const lead = LEAD_END.exec(words)?.[0] ?? '';
  words = words.slice(lead.length);
  if (!lead && !dash) return null;
  if (!HEBREW_LETTER.test(words[0] ?? '') || !WORD_END.test(words)) return null;
  return { text: `${head}${dash ? '- ' : ''}${words}${lead}${tail}`, op: dash ? (lead ? 'b' : 'd') : 'p' };
}

/**
 * A line stored for left-to-right players inside a RIGHT file (rule 4, Nov 29): it opens with ONE end mark (. , ! ? : ;)
 * right before a Hebrew letter, ends with none, and has no dialogue dash at its end. A right line never begins so ("...",
 * "…" or a run of marks is speech continued, and is no witness), so this line alone is moved, op `p`, like a flipped
 * file's. The report found right files that still held dozens of such lines (a translation put together from two
 * sources): judged as a whole they were right, and those lines kept their stop at the wrong end.
 */
export function strayFlip(line: string): { text: string; op: FlipOp } | null {
  if (endMarkAt(line) !== 'start') return null;
  const u = unflipLine(line);
  return u && u.op === 'p' ? u : null;
}

/** One end mark, or "?!" / "!?": what ends a sentence for sure (an ellipsis may be speech that trails off). */
const ONE_END = /^(?:[.,!?:;]|\?!|!\?)$/;
/**
 * A Hebrew line whose sentence ends with its end mark and THEN a dialogue dash ("שלום. -", "מה קרה?-"): drawn right to
 * left, the dash shows at the line's end, after the full stop. A dash after a sentence's end mark is never speech cut
 * off (that is "שלום -", with no mark), so it is the dash of the line's speaker, and goes to the start: "- שלום.". This
 * is judged line by line, in a right file as in a flipped one. Null: anything else (no Hebrew letter, the words do not
 * begin with a Hebrew letter or do not end with a letter, a digit or a closing quote before the mark, an ellipsis
 * before the dash, a line that already begins with a dash). `undoFlip` with the same op gives the line back exactly.
 */
export function dashAfterEnd(line: string): { text: string; op: FlipOp } | null {
  const { head, core, tail } = cut(line);
  if (!HEBREW_LETTER.test(core) || core.startsWith('-')) return null;
  const m = /^(.*?)([.,!?:;]+)( ?)-$/.exec(core);
  if (!m || !ONE_END.test(m[2]) || !HEBREW_LETTER.test(m[1][0] ?? '') || !WORD_END.test(m[1])) return null;
  return { text: `${head}- ${m[1]}${m[2]}${tail}`, op: m[3] ? 'e' : 'g' };
}

/** A line `unflipLine` or `dashAfterEnd` moved, given back as it was. A line that is not what the op made is left as it is. */
export function undoFlip(line: string, op: FlipOp): string {
  const { head, core, tail } = cut(line);
  if (op === 'e' || op === 'g') {
    if (!core.startsWith('- ') || !TRAIL_END.test(core)) return line;
    return `${head}${core.slice(2)}${op === 'e' ? ' -' : '-'}${tail}`;
  }
  let words = core;
  if (op !== 'p') {
    if (!words.startsWith('- ')) return line;
    words = words.slice(2);
  }
  let lead = '';
  if (op !== 'd') {
    lead = TRAIL_END.exec(words)?.[0] ?? '';
    if (!lead) return line;
    words = words.slice(0, -lead.length);
  }
  return `${head}${lead}${words}${op === 'p' ? '' : ' -'}${tail}`;
}

/**
 * The lines of a file as they should be, and how many moved: a flipped file's lines set right (`unflipLine`), in a
 * right file a line stored for left-to-right players (`strayFlip`), and in any file a dialogue dash that stands after its sentence's end mark taken to the start (`dashAfterEnd`).
 */
export function unflipAll(lines: string[]): { lines: string[]; moved: number } {
  const flipped = fileFlipped(lines);
  let moved = 0;
  const out = lines.map((l) => {
    const u = (flipped ? unflipLine(l) : strayFlip(l)) ?? dashAfterEnd(l);
    if (u) moved++;
    return u ? u.text : l;
  });
  return { lines: out, moved };
}

/**
 * A file's whole text as one short name: the moves of a file are put back only into the very text that was written
 * (a file re-timed or replaced since is not what was moved: its punctuation stays where it now is).
 */
export const textSig = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 24);

/** The moves of one file, written short: each line's place counted from the one before it, with its op ("p3,b1,d12"). */
export function encodeMoves(moves: [at: number, op: FlipOp][]): string {
  let last = -1;
  return moves.map(([at, op]) => `${op}${at - last}${((last = at), '')}`).join(',');
}
export function decodeMoves(s: string): Map<number, FlipOp> | null {
  const out = new Map<number, FlipOp>();
  let at = -1;
  for (const part of s.split(',')) {
    const m = /^([pdbeg])(\d+)$/.exec(part);
    if (!m || Number(m[2]) < 1) return null;
    at += Number(m[2]);
    out.set(at, m[1] as FlipOp);
  }
  return out;
}
