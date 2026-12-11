// Hebrew subtitle files made for players that lay lines out left to right (engines/unflip.ts, docs/STATE-MACHINES.md
// 9.22): the end punctuation of each sentence stored at the start of the line. How a flipped file is told from a right
// one, how its lines are set right by the marks' rule, how "take it all out" puts every mark back exactly, and what
// a Google Cast device is sent. Made-up lines only; direction marks by their numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cueLines, markText, planText, tidyFile, type FlipMemory } from '../src/engines/rtl.ts';
import { dashAfterEnd, fileFlipped, undoFlip, unflipAll, unflipLine } from '../src/engines/unflip.ts';
import { srtToVtt } from '../src/tv/cast/subtitles.ts';

const RLE = '\u202B';
const PDF = '\u202C';
const RLM = '\u200F';
const BOM = '\uFEFF';
const ANY_MARK = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
const T = (n: number) => `00:00:${String(10 + n * 3).padStart(2, '0')},000 --> 00:00:${String(12 + n * 3).padStart(2, '0')},000`;
const srt = (cues: string[][], eol = '\n') => cues.map((lines, i) => [String(i + 1), T(i), ...lines].join(eol)).join(eol + eol) + eol;

/** A file as a subtitle site sends it for left-to-right players: every sentence's end mark at the line's start. */
const FLIPPED = srt([
  ['.שלום לכולם'],
  ['?מה שלומך', '!טוב מאוד'],
  ['.הכונן הקשיח נעלם -', '?איפה הוא -'],
  ['...אני לא יודע'],
  ['<i>.זה היה מזמן</i>'],
  ['{\\an8}?!באמת'],
  ['זו שורה בלי סימן', ',ועוד אחת'],
  ['.5 שקלים בלבד'],
  ['OK.'],
  ['ונגמר.'],
]);
/** The same file as a right-to-left line has it. */
const RIGHT = srt([
  ['שלום לכולם.'],
  ['מה שלומך?', 'טוב מאוד!'],
  ['- הכונן הקשיח נעלם.', '- איפה הוא?'],
  ['אני לא יודע...'],
  ['<i>זה היה מזמן.</i>'],
  ['{\\an8}באמת?!'],
  ['זו שורה בלי סימן', 'ועוד אחת,'],
  ['.5 שקלים בלבד'],
  ['OK.'],
  ['ונגמר.'],
]);
/** A right file whose continued sentences begin with "...": nothing in it may move. */
const CONTINUED = srt([
  ['אני הולך הביתה,', 'ואחר כך'],
  ['...לעבודה'],
  ['...ושם אחכה לך'],
  ['ונדבר על הכול.'],
  ['- מה?', '- שמעת אותי.'],
  ['טוב, נתראה!'],
]);

const memory = () => {
  const m = new Map<string, string>();
  const flips: FlipMemory = { get: (sig) => m.get(sig) ?? null, put: (sig, moves) => void m.set(sig, moves) };
  return { m, flips };
};

test('a flipped file is told by its lines: most Hebrew lines that carry an end mark carry it at the start', () => {
  assert.equal(fileFlipped(cueLines(FLIPPED)), true);
  assert.equal(fileFlipped(cueLines(RIGHT)), false);
  assert.equal(fileFlipped(cueLines(CONTINUED)), false);
  // One line alone is no witness, and lines with no Hebrew letter are not counted.
  assert.equal(fileFlipped(['.שלום', 'OK.', '.5']), false);
});

test('in a flipped file the end marks go to the end of the words and a dialogue dash to their start; tags, a position block, numbers, English and lines already right stay', () => {
  assert.equal(markText(FLIPPED, 'off', memory().flips), FLIPPED);
  const made = planText(FLIPPED, 'wrap', memory().flips);
  assert.equal(made.text.replace(ANY_MARK, ''), RIGHT);
  assert.equal(made.moved, 9);
  // Each Hebrew line still carries exactly one pair of marks, inside its tags.
  assert.ok(made.text.includes(`<i>${RLE}זה היה מזמן.${PDF}</i>`));
  assert.ok(made.text.includes(`{\\an8}${RLE}באמת?!${PDF}`));
});

test('a right file with a few lines that open with "..." is not touched: the file is judged as a whole', () => {
  const made = planText(CONTINUED, 'wrap', memory().flips);
  assert.equal(made.moved, 0);
  assert.equal(made.keep, undefined);
  assert.equal(made.text.replace(ANY_MARK, ''), CONTINUED);
});

test('one line by itself: what is moved and what is left alone; a moved line goes back exactly', () => {
  for (const [from, to] of [
    ['.שלום', 'שלום.'],
    ['...נו', 'נו...'],
    ['?!מה', 'מה?!'],
    [',אז', 'אז,'],
    ['.הוא אמר "כן"', 'הוא אמר "כן".'],
    ['.עד 2026', 'עד 2026.'],
    ['.מה קרה -', '- מה קרה.'],
    ['מה קרה -', '- מה קרה'],
    ['<b>.רחוק</b>', '<b>רחוק.</b>'],
    ['{\\an8}  .רחוק  ', '{\\an8}  רחוק.  '],
  ]) {
    const u = unflipLine(from);
    assert.equal(u?.text, to, from);
    assert.equal(undoFlip(u!.text, u!.op), from, from);
  }
  // Left alone: no Hebrew, a number at the start, a space or a tag after the mark, already right, a dash already first,
  // a word that ends with a bracket, a hyphen glued to a word.
  for (const line of ['.Hello', '.5 שקלים', ':30 דקות', '. שלום', '.<i>שלום</i>', 'שלום.', '.שלום.', '- .שלום', '.(שלום)', '  <b>.רחוק</b> ', 'מה-', '10:30 בבוקר']) assert.equal(unflipLine(line), null, line);
});

test('"take it all out" puts every moved mark back where the file had it, byte for byte: Windows line ends, a byte-order mark and the site’s own marks aside', () => {
  const { flips } = memory();
  const windows = BOM + FLIPPED.replace(/\n/g, '\r\n');
  for (const src of [FLIPPED, windows]) {
    const wrapped = markText(src, 'wrap', flips);
    assert.notEqual(wrapped.replace(ANY_MARK, ''), src);
    assert.equal(markText(wrapped, 'off', flips), src);
  }
  // A file that came with the site's own marks: they go (that is what taking the marks out means), the punctuation comes back.
  const marked = FLIPPED.replace('.שלום לכולם', `${RLM}.שלום לכולם${RLM}`);
  assert.equal(markText(markText(marked, 'wrap', flips), 'off', flips), FLIPPED);
});

test('the rule applied again to its own result moves nothing more, in both modes', () => {
  const { flips, m } = memory();
  const once = markText(FLIPPED, 'wrap', flips);
  assert.equal(m.size, 1);
  const again = planText(once, 'wrap', flips);
  assert.deepEqual([again.text, again.moved, again.keep], [once, 0, undefined]);
  const off = markText(once, 'off', flips);
  assert.equal(markText(off, 'off', flips), off);
});

test('the moves are put back only into the very text that was written: a file re-timed or changed since keeps its punctuation where it now is (only its marks go)', () => {
  const { flips } = memory();
  const wrapped = markText(FLIPPED, 'wrap', flips);
  // Re-timed by somebody since: not what was written, so nothing is guessed (its marks still go).
  const retimed = wrapped.replace(/00:00:(\d\d),000/g, (_s, n) => `00:01:${n},500`);
  assert.equal(markText(retimed, 'off', flips), RIGHT.replace(/00:00:(\d\d),000/g, (_s, n) => `00:01:${n},500`));
  const other = wrapped.replace('שלום לכולם', 'שלום לכולן');
  assert.equal(markText(other, 'off', flips), RIGHT.replace('שלום לכולם', 'שלום לכולן'));
});

test('with the marks off a flipped file nobody moved stays as it came, and without the memory nothing is moved at all', () => {
  assert.equal(markText(FLIPPED, 'off', memory().flips), FLIPPED);
  assert.equal(markText(FLIPPED, 'wrap').replace(ANY_MARK, ''), FLIPPED);
});

test('the writer keeps the moves before it writes the file, says how many lines moved, and puts them back with the marks off', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-unflip-'));
  const file = path.join(d, 'Made Up (2026).he.srt');
  fs.writeFileSync(file, FLIPPED);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, old, old);
  const { flips, m } = memory();
  let keptFirst = false;
  const r = await tidyFile(file, 'wrap', { there: () => true, flips, beforeWrite: () => void (keptFirst = m.size === 1) });
  assert.deepEqual([r.end, r.moved, keptFirst], ['changed', 9, true]);
  assert.equal(fs.readFileSync(file, 'utf8').replace(ANY_MARK, ''), RIGHT);
  // The memory could not be written: the file is not written either.
  const other = path.join(d, 'Other (2026).he.srt');
  fs.writeFileSync(other, FLIPPED.replace('ונגמר', 'ונגמר שוב'));
  fs.utimesSync(other, old, old);
  const broken: FlipMemory = { get: () => null, put: () => { throw new Error('disk full'); } };
  assert.equal((await tidyFile(other, 'wrap', { there: () => true, flips: broken })).end, 'failed');
  assert.equal(fs.readFileSync(other, 'utf8'), FLIPPED.replace('ונגמר', 'ונגמר שוב'));
  fs.utimesSync(file, old, old);
  const back = await tidyFile(file, 'off', { there: () => true, flips });
  assert.deepEqual([back.end, back.moved], ['changed', 9]);
  assert.equal(fs.readFileSync(file, 'utf8'), FLIPPED);
});

test('the Google Cast track of a flipped file has its end marks at the end, also when the file was never marked; a right file is sent as it is', () => {
  const vtt = srtToVtt(FLIPPED, 0)!;
  assert.ok(vtt.includes(`${RLM}שלום לכולם.${RLM}`));
  assert.ok(vtt.includes(`${RLM}- הכונן הקשיח נעלם.${RLM}`));
  assert.ok(vtt.includes(`${RLM}<i>זה היה מזמן.</i>${RLM}`));
  assert.ok(vtt.includes(`${RLM}.5 שקלים בלבד${RLM}`));
  assert.ok(!vtt.includes('.שלום'));
  // A right file, marked by the library pass or not: nothing moves.
  for (const src of [CONTINUED, markText(CONTINUED, 'wrap')]) {
    const v = srtToVtt(src, 0)!;
    assert.ok(v.includes(`${RLM}...לעבודה${RLM}`));
    assert.ok(v.includes(`${RLM}ואחר כך${RLM}`));
  }
  // And the file the library pass already set right is not moved again.
  assert.equal(srtToVtt(markText(FLIPPED, 'wrap', memory().flips), 0), vtt);
  // From rule 4 a single line that opens with one end mark is set right by itself too (a right line never begins so).
  assert.deepEqual(unflipAll(['.שלום']).lines, ['שלום.']);
  assert.deepEqual(unflipAll(['...שלום']).lines, ['...שלום']);
});

// The independent check's cases: right files that must never change, whatever their mix of lines.
const build = (cues: string[][]) => cues.map((c, i) => `${i + 1}\n00:00:0${i % 10},000 --> 00:00:0${i % 10},900\n${c.join('\n')}`).join('\n\n') + '\n';
const RIGHT_FILES: Record<string, string[][]> = {
  'continued sentences that open with "...", and few final stops': [['אני לא יודע', 'מה אתה רוצה ממני'], ['...אבל אני אגלה'], ['אתה בא איתי?'], ['...כי אין לי זמן'], ['ואז הוא אמר לי'], ['...שהוא לא יבוא'], ['חכה רגע'], ['...אני כבר בא']],
  'a song between the lines': [['♪ אני הולך הביתה ♪'], ['...ולא חוזר'], ['...אף פעם'], ['למה?']],
  'the end mark on the first line of a cue only': [['שלום.', 'מה שלומך'], ['טוב.', 'ואתה'], ['...ואז', 'הוא הלך']],
  'lines for the hard of hearing in brackets': [['[צחוק]'], ['...ואז הוא נפל'], ['(צועק) עזרה!'], ['...אל תלך'], ['[מוזיקה]'], ['...בבקשה']],
  'speech cut off with a dash': [['...ואז הוא', 'אמר לי -'], ['...שהוא לא יבוא'], ['...ואני']],
  'an ellipsis of one character': [['…ואז'], ['…הלכנו'], ['הביתה']],
};

test('a right file is never changed by the move, however few of its lines end with a mark: only a single end mark that opens a line is a witness, never an ellipsis or a dash', () => {
  for (const [name, cues] of Object.entries(RIGHT_FILES)) {
    const src = build(cues);
    assert.equal(fileFlipped(cueLines(src)), false, name);
    const made = planText(src, 'wrap', memory().flips);
    assert.deepEqual([made.moved, made.text], [0, planText(src, 'wrap', null).text], name);
    assert.equal(srtToVtt(src, 0), srtToVtt(src.replace(/x/g, 'x'), 0));
    assert.ok(!srtToVtt(src, 0)!.includes('ואז...'), name);
  }
  // A file flipped in part (some lines already right) is still flipped, and its right lines stay.
  const part = build([['.שלום'], ['?מה שלומך'], ['טוב, תודה.'], ['...ואז', 'הוא הלך'], ['?!באמת']]);
  const made = planText(part, 'wrap', memory().flips);
  assert.deepEqual(cueLines(made.text), ['שלום.', 'מה שלומך?', 'טוב, תודה.', 'ואז...', 'הוא הלך', 'באמת?!']);
});

test('a line with a space after its closing tag is moved too, and goes back exactly', () => {
  const u = unflipLine('<i>.אמא</i> ');
  assert.equal(u?.text, '<i>אמא.</i> ');
  assert.equal(undoFlip(u!.text, u!.op), '<i>.אמא</i> ');
  const src = build([['<i>.אמא</i> '], ['?מה'], ['.טוב']]);
  const { flips } = memory();
  const wrapped = markText(src, 'wrap', flips);
  assert.ok(wrapped.includes(`<i>${RLE}אמא.${PDF}</i> `));
  assert.equal(markText(wrapped, 'off', flips), src);
});

test('"take it all out" leaves a right file alone even when a flipped copy of the same words was set right before it', () => {
  const R = build([['שלום.'], ['מה שלומך?'], ['- טוב, תודה.']]);
  const F = build([['.שלום'], ['?מה שלומך'], ['.טוב, תודה -']]);
  // Two memories as the machine keeps them: one for each file's place.
  const at = new Map<string, string>();
  const placed = (place: string): FlipMemory => ({ get: (sig) => at.get(`${place}|${sig}`) ?? null, put: (sig, moves) => void at.set(`${place}|${sig}`, moves) });
  const fixedF = markText(F, 'wrap', placed('f'));
  const marksR = markText(R, 'wrap', placed('r'));
  assert.equal(fixedF, marksR);
  assert.equal(markText(marksR, 'off', placed('r')), R);
  assert.equal(markText(fixedF, 'off', placed('f')), F);
});

test('the Google Cast track judges the whole file, also the cues before where the film resumes, and keeps a mark inside a line', () => {
  const tail = build([['.שלום'], ['?מה'], ['.טוב'], ['?למה'], ['...ואז הלכתי'], ['...לבית'], ['...שלי']]);
  const lines = (s: number) => srtToVtt(tail, s)!.split('\n').filter((l) => /[א-ת]/.test(l));
  assert.deepEqual(lines(4.5), [`${RLM}ואז הלכתי...${RLM}`, `${RLM}לבית...${RLM}`, `${RLM}שלי...${RLM}`]);
  const right = build([['שלום.'], ['מה שלומך?'], ['טוב.'], ['למה?'], ['ואז הלכתי'], ['...לבית'], ['...שלי']]);
  assert.deepEqual(srtToVtt(right, 4.5)!.split('\n').filter((l) => /[א-ת]/.test(l)), [`${RLM}ואז הלכתי${RLM}`, `${RLM}...לבית${RLM}`, `${RLM}...שלי${RLM}`]);
  // A left-to-right mark that holds a negative number together stays.
  const vtt = srtToVtt('1\n00:00:01,000 --> 00:00:02,000\nהטמפרטורה \u200E-5\u200E מעלות.\n', 0)!;
  assert.ok(vtt.includes(`${RLM}הטמפרטורה \u200E-5\u200E מעלות.${RLM}`));
});

// A seeded walk over made-up files: right files never move, flipped ones come out right, twice is once, and the
// marks taken out give back the file byte for byte.
test('over many made-up files: a right file is never moved, a flipped one comes out right where it moves, the rule twice is the rule once, and the undo is exact', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const WORDS = ['שלום', 'מה', 'קרה', 'אני', 'לא', 'יודע', 'בסדר', 'ג׳ון', '5', '1.5', '10:30', 'OK', '"כן"', 'Plex', 'ה-5', 'אמא', 'לך', 'בבית'];
  const ENDS = ['.', '?', '!', ',', '...', '?!', '…', ':', ''];
  const HEADS = ['', '<i>', '{\\an8}', '{\\an8}<i>', '<font color="#ffff00">', ' '];
  const tailOf = (h: string) => (h.includes('<font') ? '</font>' : h.includes('<i>') ? '</i>' : '') + (rnd() < 0.1 && !h.includes('<') ? ' ' : '');
  const lineOf = () => {
    let w = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(WORDS)).join(' ');
    if (!/^[א-ת]/.test(w)) w = `אז ${w}`;
    const [end, dash, h] = [pick(ENDS), rnd() < 0.2, pick(HEADS)];
    const t = tailOf(h);
    return { right: `${h}${dash ? '- ' : ''}${w}${end}${t}`, flipped: `${h}${end}${w}${dash ? ' -' : ''}${t}` };
  };
  const make = (cues: string[][], eol: string, bom: boolean) => (bom ? '\uFEFF' : '') + cues.map((c, i) => `${i + 1}${eol}00:00:${String(i % 60).padStart(2, '0')},000 --> 00:00:${String(i % 60).padStart(2, '0')},900${eol}${c.join(eol)}`).join(eol + eol) + eol;
  for (let n = 0; n < 600; n++) {
    const [eol, bom, count] = [pick(['\n', '\r\n']), rnd() < 0.3, 3 + Math.floor(rnd() * 25)];
    const R: string[][] = [];
    const F: string[][] = [];
    for (let c = 0; c < count; c++) {
      const r: string[] = [];
      const f: string[] = [];
      for (let j = 0, k = 1 + Math.floor(rnd() * 2); j < k; j++) {
        const l = lineOf();
        r.push(l.right);
        f.push(l.flipped);
      }
      R.push(r);
      F.push(f);
    }
    const right = make(R, eol, bom);
    const flipped = make(F, eol, bom);
    assert.equal(planText(right, 'wrap', memory().flips).text, planText(right, 'wrap', null).text, right);
    const { flips } = memory();
    const fixed = markText(flipped, 'wrap', flips);
    if (fileFlipped(cueLines(flipped))) {
      const got = cueLines(fixed);
      const want = cueLines(right);
      cueLines(flipped).forEach((orig, i) => {
        if (unflipLine(orig)) assert.equal(got[i], want[i], orig);
      });
    }
    assert.equal(markText(fixed, 'wrap', flips), fixed);
    assert.equal(markText(fixed, 'off', flips), flipped);
  }
});

test('a Hebrew line that ends with its full stop and then a dialogue dash gets the dash at its start, in a right file too, and goes back exactly with the marks off', () => {
  // A right file (most lines end with their mark): before, only a flipped file's lines moved, so these kept the dash last.
  const src = build([['שלום לכולם.'], ['מה קרה? -'], ['אני הולך הביתה. -', '<i>זה הכול.-</i>'], ['טוב, תודה.']]);
  assert.equal(fileFlipped(cueLines(src)), false);
  const { flips } = memory();
  const made = planText(src, 'wrap', flips);
  assert.equal(made.moved, 3);
  assert.deepEqual(cueLines(made.text), ['שלום לכולם.', '- מה קרה?', '- אני הולך הביתה.', '<i>- זה הכול.</i>', 'טוב, תודה.']);
  const wrapped = markText(src, 'wrap', flips);
  assert.ok(wrapped.includes(`${RLE}- אני הולך הביתה.${PDF}`));
  assert.ok(wrapped.includes(`<i>${RLE}- זה הכול.${PDF}</i>`));
  // Twice is once, and "take it all out" gives the file back byte for byte.
  assert.equal(markText(wrapped, 'wrap', flips), wrapped);
  assert.equal(markText(wrapped, 'off', flips), src);
  // The Google Cast track gets the dash at the start too.
  assert.ok(srtToVtt(src, 0)!.includes(`${RLM}- אני הולך הביתה.${RLM}`));
});

test('a dash after an ellipsis, a dash with no end mark before it, a line that begins with a dash and a line with no Hebrew word first are left as they are', () => {
  for (const l of ['אני חושב... -', 'אני חושב -', 'אני חושב…-', '- כן. -', '5 שקלים. -', 'OK. -', 'שלום', 'שלום.', '(צוחק). -'])
    assert.equal(dashAfterEnd(l), null, l);
  for (const [l, text, op] of [['שלום. -', '- שלום.', 'e'], ['מה?!-', '- מה?!', 'g'], ['{\\an8}"כן". -', null, null], ['כן, -', '- כן,', 'e']] as const) {
    const u = dashAfterEnd(l);
    assert.equal(u?.text ?? null, text, l);
    if (u) {
      assert.equal(u.op, op, l);
      assert.equal(undoFlip(u.text, u.op), l, l);
    }
  }
});

test('a line stored for left-to-right players inside a right file is set right by itself, and goes back exactly with the marks off', () => {
  // Nov 29, the owner on his phone: "אנחנו הבורג. אתם תוטמעו. התנגדות לא תועיל" with its final full stop at the right.
  // The report's last five files, as written: right files (most lines end with their mark) that still held 21 to 43
  // lines opening with their end mark — a file judged as a whole as right left those lines as they came.
  const cues = [['.אנחנו הבורג. אתם תוטמעו. התנגדות לא תועיל'], ['שלום לכולם.'], ['מה קרה?'], ['טוב מאוד!'], ['...ואז', 'הוא הלך'], ['?מה אמרת'], ['.שלום -'], ['5. דברים'], ['<i>הכל בסדר.</i>']];
  const src = build(cues);
  assert.equal(fileFlipped(cueLines(src)), false);
  const { flips } = memory();
  const made = markText(src, 'wrap', flips);
  assert.deepEqual(cueLines(made), ['אנחנו הבורג. אתם תוטמעו. התנגדות לא תועיל.', 'שלום לכולם.', 'מה קרה?', 'טוב מאוד!', '...ואז', 'הוא הלך', 'מה אמרת?', '.שלום -', '5. דברים', '<i>הכל בסדר.</i>']);
  assert.equal(markText(made, 'wrap', flips), made, 'the rule twice is the rule once');
  assert.equal(markText(made, 'off', flips), src, '"take it all out" gives the file back as it came');
  // The Google Cast track gets the same.
  assert.ok(unflipAll(cueLines(src)).lines.includes('אנחנו הבורג. אתם תוטמעו. התנגדות לא תועיל.'));
});
