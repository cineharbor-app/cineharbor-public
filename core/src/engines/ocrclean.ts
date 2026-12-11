/**
 * The clean-up of English text read from subtitle pictures (engines/subocr.ts), before it is written as a subtitle
 * file and translated. A text reader mistakes some letters for others in a known way: an "I" read as "l", "|" or "1",
 * an "o" as "0", an apostrophe lost or split off, a word broken over two lines with a hyphen. Each rule below is
 * plain and decides by the English word list (engines/ocrwords.ts): a reading is changed only into a word of the list,
 * or by a rule that holds in English whatever the word (a lone "l" is "I"; a digit inside a word of letters is a
 * letter). What no rule can tell is left as it was read. The times are not touched here: they come from the pictures.
 */
import { isEnglishWord } from './ocrwords.ts';

export interface CleanCounts {
  /** Words read (anything with a letter). */
  words: number;
  /** Words or joins changed by a rule. */
  fixed: number;
  /** Words, after the clean-up, in no list (names, made-up words, and readings no rule could mend). */
  unknown: number;
  /** Lines left out: a sound note wholly in brackets, or a line with no letter (a music sign read as a mark). */
  dropped: number;
}

export const noCounts = (): CleanCounts => ({ words: 0, fixed: 0, unknown: 0, dropped: 0 });

/** The endings an apostrophe joins to a word. */
const ENDINGS = new Set(['s', 't', 'm', 're', 've', 'll', 'd']);
/** Words that are a contraction's start before "n't" lost its apostrophe ("don t"). */
const NT = new Set(['don', 'can', 'won', 'isn', 'aren', 'wasn', 'weren', 'didn', 'doesn', 'couldn', 'wouldn', 'shouldn', 'haven', 'hasn', 'hadn', 'mustn', 'needn', 'ain']);
/** Words whose "'s" ("it is", "let us") is often read as " s". */
const S_AFTER = new Set(['it', 'that', 'what', 'there', 'here', 'he', 'she', 'who', 'where', 'let', 'how', 'everything', 'nothing', 'something', 'one']);

/** A word of the list, also with "'s" or a plural's "s'" on it, or each part of a hyphenated word. */
export function known(word: string): boolean {
  const w = word.toLowerCase();
  if (!w) return false;
  if (isEnglishWord(w)) return true;
  if (/'s$/.test(w) && isEnglishWord(w.slice(0, -2))) return true;
  if (/s'$/.test(w) && isEnglishWord(w.slice(0, -1))) return true;
  // "talkin'", "nothin'": a dropped g.
  if (/in'$/.test(w) && isEnglishWord(`${w.slice(0, -1)}g`)) return true;
  if (w.includes('-')) return w.split('-').every((p) => !p || known(p));
  return false;
}

/** The letters a reader takes for one another, by what was read: what else each may be. */
const LOOKALIKES: Record<string, string[]> = {
  l: ['I', 'i'],
  I: ['l', 'i'],
  '1': ['l', 'I', 'i'],
  '|': ['I', 'l'],
  '0': ['o', 'O'],
  O: ['0'],
  o: ['0'],
  '!': ['l', 'I'],
};
/** Lookalikes that are not letters: inside a word of letters, a word never holds them. */
const NOT_LETTER = /[01|!]/;

/**
 * One word (no space, no punctuation around it) as it should read. Returns the word itself when nothing is known
 * better. A number read with a letter in it ("1O", "l99O") becomes the number; a word read with a lookalike becomes
 * the word of the list it spells with the fewest letters changed (most likely first: the reading's own case kept).
 */
export function fixWord(w: string): string {
  if (!w) return w;
  // The pronoun "I", read as a stick.
  if (/^[l|1]$/.test(w)) return 'I';
  // A number: digits and lookalikes, beginning with a digit or at least half of them digits ("1O", "2l", "l99O", "1O:3O").
  const digitsOnly = w.replace(/[:.,]/g, '');
  if (/^[0-9OoIl|]+$/.test(digitsOnly) && /\d/.test(digitsOnly) && (/^\d/.test(digitsOnly) || digitsOnly.replace(/\D/g, '').length * 2 >= digitsOnly.length))
    return w.replace(/[Oo]/g, '0').replace(/[Il|]/g, '1');
  if (known(w)) return w;
  // Lookalikes at up to six places; every combination of what each may be, fewest changes first.
  const spots = [...w].map((ch, i) => (LOOKALIKES[ch] ? i : -1)).filter((i) => i >= 0).slice(0, 6);
  if (!spots.length) return w;
  let best: { word: string; changes: number } | null = null;
  const chars = [...w];
  const walk = (k: number, changes: number) => {
    if (best && changes > best.changes) return;
    if (k === spots.length) {
      const cand = chars.join('');
      if (changes && !NOT_LETTER.test(cand) && known(cand) && (!best || changes < best.changes)) best = { word: cand, changes };
      return;
    }
    const at = spots[k];
    const was = chars[at];
    walk(k + 1, changes);
    for (const alt of LOOKALIKES[was]) {
      chars[at] = alt;
      walk(k + 1, changes + 1);
    }
    chars[at] = was;
  };
  walk(0, 0);
  if (best) return (best as { word: string }).word;
  // No word of the list: a digit or a stick inside a word of letters is still a letter ("Jen0va" is a name).
  if (/[A-Za-z]/.test(w) && NOT_LETTER.test(w) && /^[A-Za-z01|!']+$/.test(w)) {
    return [...w]
      .map((ch, i) => {
        if (ch === '0') return /[A-Z]/.test(w[i + 1] ?? '') || (i === 0 && /[A-Z]/.test(w[1] ?? '')) ? 'O' : 'o';
        if (ch === '1' || ch === '|' || ch === '!') return i === 0 ? 'I' : 'l';
        return ch;
      })
      .join('');
  }
  return w;
}

/** The marks the reader gives for quotes and apostrophes, as plain ones (a translation reads them alike). */
function plainMarks(s: string): string {
  return s
    .replace(/[‘’‛`´]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/''/g, '"')
    .replace(/,,/g, '"');
}

/** One line as read, cleaned. `c` is counted into. */
export function cleanLine(raw: string, c: CleanCounts): string {
  let s = plainMarks(raw);
  /** A rule: each match replaced by what `to` gives; null leaves that match as it was (and is not counted). */
  const fix = (re: RegExp, to: (...m: string[]) => string | null) => {
    s = s.replace(re, (...m: string[]) => {
      const v = to(...m);
      if (v == null || v === m[0]) return m[0];
      c.fixed++;
      return v;
    });
  };
  // Italic marks and their misreadings (no subtitle file made here holds any).
  fix(/<\/?\s*[iIl1|]\s*>/g, () => '');
  // An apostrophe set apart from its word ("don ' t", "it 's", "you' re").
  fix(/\b([A-Za-z]+)(?: '|' | ' )([A-Za-z]{1,2})\b/g, (_m, a, b) => (ENDINGS.has(b.toLowerCase()) ? `${a}'${b}` : null));
  // A double quote read for an apostrophe inside a word ("don"t").
  fix(/\b([A-Za-z]+)"(t|s|m|re|ve|ll|d)\b/g, (_m, a, b) => `${a}'${b}`);
  // An apostrophe lost: "don t", "it s", "I m", "you re".
  fix(/\b([A-Za-z]+) t\b/g, (_m, a) => (NT.has(a.toLowerCase()) ? `${a}'t` : null));
  fix(/\b([A-Za-z]+) s\b/g, (_m, a) => (S_AFTER.has(a.toLowerCase()) ? `${a}'s` : null));
  fix(/(^|[^A-Za-z'])[Il|1] (m|ve|ll|d)\b/g, (_m, pre, b) => `${pre}I'${b}`);
  fix(/\b(you|we|they) (re|ve|ll|d)\b/gi, (_m, a, b) => `${a}'${b}`);

  // Word by word: what surrounds a word (quotes, brackets, punctuation) is kept, the word is mended.
  const tokens = s.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const tok of tokens) {
    const m = /^([("\[\-¿¡]*)(.*?)([.,!?;:")\]…]*)$/.exec(tok);
    let [, lead, core, trail] = m ?? ['', '', tok, ''];
    // "I" read as "|" or "l" before its apostrophe: "l'm", "|'ll".
    // A stick read for "!" at the end of a word ("Help|"): the mark it was.
    if (/[A-Za-z]{2}\|+$/.test(core)) {
      core = core.replace(/\|+$/, '');
      trail = `!${trail}`;
      c.fixed++;
    }
    const contracted = /^([l|1])('(?:m|ll|ve|d))$/i.exec(core);
    if (contracted) {
      core = `I${contracted[2]}`;
      c.fixed++;
    } else if (core) {
      // A word of two parts joined by an apostrophe keeps it; each part is mended alone only when the whole is no word.
      const fixed = fixWord(core);
      if (fixed !== core) {
        c.fixed++;
        core = fixed;
      }
    }
    if (/[A-Za-z]/.test(core)) {
      c.words++;
      if (!known(core.replace(/^'+|'+$/g, '')) && !/^\d/.test(core)) c.unknown++;
    }
    out.push(lead + core + trail);
  }
  s = out.join(' ');
  // Spaces before the marks that end a word, and inside quotes and brackets.
  s = s.replace(/ +([.,!?;:…])/g, '$1').replace(/([(\[]) +/g, '$1').replace(/ +([)\]])/g, '$1');
  // A speaker's dash at the start, set apart from what is said ("-Where" -> "- Where").
  s = s.replace(/^-(?=[A-Za-z"'])/, '- ');
  return s.trim();
}

/** A line that is a sound note, wholly in brackets ("[DOOR CLOSES]", "(sighs)"). */
const NOTE = /^[\[(][^\])]*[\])]$/;
/** Music signs read as a mark at a line's start or end ("# Over the sea #"). */
const MUSIC = /^[#♪♫&*]+\s+|\s+[#♪♫&*]+$/g;

/**
 * One subtitle's lines as read, cleaned: sound notes and lines with no letter left out, a word broken over two lines
 * with a hyphen joined when the whole is a word. Empty when nothing is left.
 */
export function cleanCue(lines: string[], c: CleanCounts): string[] {
  const kept: string[] = [];
  for (const raw of lines) {
    let line = raw.replace(MUSIC, '').trim();
    if (!/[A-Za-z0-9]/.test(line) || NOTE.test(line)) {
      if (line) c.dropped++;
      continue;
    }
    line = cleanLine(line, c);
    // A note before what is said on the same line ("[sighs] Fine."): the note goes.
    const after = line.replace(/^(-\s*)?[\[(][^\])]*[\])]\s*/, '$1');
    if (after !== line && /[A-Za-z]/.test(after)) {
      line = after;
      c.dropped++;
    }
    if (line) kept.push(line);
  }
  // A word broken over two lines: "some-" then "thing".
  for (let i = 0; i + 1 < kept.length; i++) {
    const a = /([A-Za-z]+)-$/.exec(kept[i]);
    const b = /^([a-z]+)(.*)$/.exec(kept[i + 1]);
    if (!a || !b || !known(a[1] + b[1])) continue;
    kept[i] = kept[i].slice(0, -a[0].length) + a[1] + b[1];
    kept[i + 1] = b[2].trim();
    c.fixed++;
  }
  return kept.filter(Boolean);
}

/** A Hebrew letter. */
const HEBREW = /[א-ת]/;
/** Direction marks a reader may leave in a line: the owner's own marks are put on the whole file afterwards (engines/rtl.ts). */
const DIRECTION_MARKS = /[‎‏‪-‮⁦-⁩]/g;

/**
 * One subtitle's Hebrew lines as read (docs 9.27 K20), cleaned by rules that hold in any language only: the English word
 * list and its lookalike rules are never applied (they would make Hebrew, and names in it, into English words), and there
 * is no Hebrew list, so no word is changed and none is counted as unknown. What it does: direction marks the reader left,
 * curly quotes and runs of spaces tidied, italic marks gone, the spaces before the marks that end a word taken out, a
 * speaker's dash set apart; sound notes wholly in brackets, music signs and lines with no letter or digit left out.
 */
export function cleanHebrewCue(lines: string[], c: CleanCounts): string[] {
  const kept: string[] = [];
  for (const raw of lines) {
    let line = plainMarks(raw.replace(DIRECTION_MARKS, '')).replace(/\s+/g, ' ').replace(MUSIC, '').trim();
    if (!/[א-תA-Za-z0-9]/.test(line) || NOTE.test(line)) {
      if (line) c.dropped++;
      continue;
    }
    line = line.replace(/<\/?\s*[iIl1|]\s*>/g, '').replace(/ +([.,!?;:…])/g, '$1').replace(/([(\[]) +/g, '$1').replace(/ +([)\]])/g, '$1');
    line = line.replace(/^-(?=\S)/, '- ').trim();
    // A note before what is said on the same line ("[צוחק] בסדר."): the note goes.
    const after = line.replace(/^(-\s*)?[\[(][^\])]*[\])]\s*/, '$1');
    if (after !== line && /[א-תA-Za-z]/.test(after)) {
      line = after.trim();
      c.dropped++;
    }
    for (const w of line.split(' ')) if (HEBREW.test(w) || /[A-Za-z]/.test(w)) c.words++;
    if (line) kept.push(line);
  }
  return kept;
}
