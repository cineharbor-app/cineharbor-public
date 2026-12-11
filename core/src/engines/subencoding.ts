/**
 * Hebrew subtitle files in an older encoding (docs/STATE-MACHINES.md 9.8, "Older encodings").
 *
 * Many Hebrew `.srt` files from subtitle sites are not UTF-8 but Windows-1255 (the Hebrew Windows code page), now and
 * then ISO-8859-8 or UTF-16 with its byte-order mark. Plex reads such a file as something else and shows question
 * marks. Such a file is read here, only when what it reads as is plainly Hebrew text, so that the one writer
 * (engines/rtl.ts) can write it as UTF-8 and mark it. Node's own TextDecoder knows these encodings: no dependency.
 * When unsure, nothing is guessed: the file stays as it is (`notUtf8`).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

export type OldEncoding = 'windows-1255' | 'iso-8859-8' | 'utf-16le' | 'utf-16be';

const HEBREW_LETTER = /[\u05D0-\u05EA]/;
const HEBREW_LETTERS = /[\u05D0-\u05EA]/g;
// What else a Hebrew subtitle file holds beyond plain ASCII: Hebrew points and signs, Hebrew-Yiddish ligatures, the
// geresh and gershayim, and the punctuation and signs of the Windows Hebrew code page (dashes, quotes, the ellipsis,
// the bullet, the shekel and euro signs, the multiplication and division signs, a no-break space, direction marks).
const HEBREW_OTHER = /[\u0591-\u05C7\u05F0-\u05F4\u00A0-\u00BF\u00D7\u00F7\u2013\u2014\u2017-\u201E\u2020-\u2022\u2026\u2030\u2039\u203A\u20AA\u20AC\u2122\u02C6\u02DC\u0192\u200E\u200F\uFEFF]/;
// A Hebrew letter right beside a Latin one: what a Latin-script file (French in Windows-1252, say) gives when it is
// read as Hebrew ("cafי"). Real Hebrew text almost never has it.
const GLUED = /[A-Za-z][\u05D0-\u05EA]|[\u05D0-\u05EA][A-Za-z]/g;

/**
 * Whether a text read from an older encoding is plainly Hebrew: at least 10 Hebrew letters; the characters beyond plain
 * ASCII are Hebrew or the code page's own punctuation, all but one in twenty; and a Hebrew letter glued to a Latin one
 * at most once in twenty Hebrew letters.
 */
export function plainlyHebrew(text: string): boolean {
  const letters = text.match(HEBREW_LETTERS)?.length ?? 0;
  if (letters < 10) return false;
  let strange = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80 || HEBREW_LETTER.test(ch) || HEBREW_OTHER.test(ch)) continue;
    strange++;
  }
  // A control character other than a tab or a line end is never in a subtitle someone wrote.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u0080-\u009F]/.test(text)) return false;
  const glued = text.match(GLUED)?.length ?? 0;
  return strange * 20 <= letters && glued * 20 <= letters;
}

const decodeAs = (bytes: Uint8Array, enc: OldEncoding): string | null => {
  try {
    // `fatal`: a byte the encoding does not have fails the read (it is not that encoding), nothing is replaced.
    return new TextDecoder(enc, { fatal: true }).decode(bytes);
  } catch {
    // Not this encoding, or a Node built without it (then nothing is converted: never guessed).
    return null;
  }
};

/**
 * The text of a file that is not UTF-8, when its encoding can be told: UTF-16 by its byte-order mark, else Windows-1255
 * (the usual one), else ISO-8859-8; the single-byte ones only when the text is plainly Hebrew (`plainlyHebrew`).
 * Null: not told (another code page, a file of several encodings, a broken file): it is left as it is.
 */
export function decodeOld(bytes: Uint8Array): { text: string; from: OldEncoding } | null {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    const from: OldEncoding = bytes[0] === 0xff ? 'utf-16le' : 'utf-16be';
    const text = decodeAs(bytes, from);
    // The decoder takes the byte-order mark away; a text that still holds a NUL is not a text.
    return text != null && !text.includes('\u0000') ? { text, from } : null;
  }
  for (const from of ['windows-1255', 'iso-8859-8'] as const) {
    const text = decodeAs(bytes, from);
    if (text != null && plainlyHebrew(text)) return { text, from };
  }
  return null;
}

/**
 * Where the original bytes of a file converted from an older encoding are kept, beside it in the same folder: a hidden
 * name that ends in no subtitle extension (no player, Plex or the subtitle engine takes it for a subtitle), with a
 * short hash of those bytes in it, so a second original of the same file never takes the place of the first.
 */
export const originalNameOf = (file: string, bytes: Uint8Array) =>
  path.join(path.dirname(file), `.${path.basename(file)}.${createHash('sha1').update(bytes).digest('hex').slice(0, 10)}.cineharbor-orig`);
