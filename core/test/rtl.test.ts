// The one rule of a Hebrew subtitle file's direction marks (engines/rtl.ts, docs/STATE-MACHINES.md 9.8): what the text
// of a file should be for a wanted mode. The marks are written by their numbers, never as raw characters: nobody can
// see them in a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MARKS_RULE, hebrewSrtName, markText } from '../src/engines/rtl.ts';

const RLE = '\u202B';
const PDF = '\u202C';
const RLM = '\u200F';
const LRM = '\u200E';
const BOM = '\uFEFF';
const ANY_MARK = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;
const HELLO = 'שלום לכולם.';
const WHAT = 'מה קרה?';
const T1 = '00:00:12,000 --> 00:00:14,500';
const T2 = '00:00:15,000 --> 00:00:17,000';

test('a Hebrew line gets one mark at its start and one at its end, each line of a cue by itself, and nothing else in the file changes', () => {
  const src = `1\n${T1}\n- ${HELLO}\n- ${WHAT}\n\n2\n${T2}\nPlex 12.\n`;
  assert.equal(markText(src, 'wrap'), `1\n${T1}\n${RLE}- ${HELLO}${PDF}\n${RLE}- ${WHAT}${PDF}\n\n2\n${T2}\nPlex 12.\n`);
});

test('the opening mark stands after a position tag and an italic tag, the closing mark before the closing tag', () => {
  const src = `1\n${T1}\n{\\an8}<i>${HELLO}</i>\n`;
  assert.equal(markText(src, 'wrap'), `1\n${T1}\n{\\an8}<i>${RLE}${HELLO}${PDF}</i>\n`);
});

test('the marks of the older fix at the ends of a line, and the translator’s pair left open across a line break, are taken out before the line is wrapped', () => {
  const older = `1\n${T1}\n${RLM}${HELLO}${RLM}\n\n2\n${T2}\n${RLE}${WHAT}\n${HELLO}${PDF}\n`;
  const want = `1\n${T1}\n${RLE}${HELLO}${PDF}\n\n2\n${T2}\n${RLE}${WHAT}${PDF}\n${RLE}${HELLO}${PDF}\n`;
  assert.equal(markText(older, 'wrap'), want);
});

test('a file that is already right comes out the same, however many times the rule is applied, in both modes', () => {
  const src = `${BOM}1\r\n${T1}\r\n${RLM}- ${HELLO}${RLM}\r\n<i>${WHAT}</i>\r\n\r\n2\r\n${T2}\r\nOK.\r\n${LRM}${HELLO}`;
  for (const want of ['wrap', 'off'] as const) {
    const once = markText(src, want);
    assert.equal(markText(once, want), once, want);
    assert.equal(markText(markText(once, want), want), once, want);
  }
});

test('taking the marks out leaves no direction mark in any line of a cue, and the words, the times and the numbers as they were', () => {
  const plain = `1\n${T1}\n- ${HELLO}\n<i>${WHAT}</i>\n\n2\n${T2}\nPlex 12.\n`;
  const marked = `1\n${T1}\n${RLM}- ${HELLO}${RLM}\n<i>${RLE}${WHAT}${PDF}</i>\n\n2\n${T2}\n${LRM}Plex 12.\n`;
  const out = markText(marked, 'off');
  assert.equal(out, plain);
  assert.ok(!ANY_MARK.test(out));
});

test('marks put in and then taken out give back a file that had none, byte for byte: Windows line ends, a byte-order mark and a last line with no end are kept', () => {
  for (const src of [
    `1\n${T1}\n- ${HELLO}\n${WHAT}\n\n2\n${T2}\nשלום Plex.\n`,
    `${BOM}1\r\n${T1}\r\n${HELLO}\r\n\r\n2\r\n${T2}\r\n<b>${WHAT}</b>`,
    `1\n${T1}\n\n${HELLO}\n\n\n\n2\n${T2}\n1999\n${WHAT}\n`,
  ]) {
    const wrapped = markText(src, 'wrap');
    assert.notEqual(wrapped, src);
    assert.ok(Buffer.from(markText(wrapped, 'off')).equals(Buffer.from(src)));
    // And the two modes differ only in the marks.
    assert.equal(wrapped.replace(/[\u202B\u202C]/g, ''), src);
  }
});

test('a line with no Hebrew letter is not wrapped; a cue’s number and its time line are never touched, and a Hebrew line outside any cue is left alone', () => {
  const src = `${HELLO}\n\n7\n${T1}\n12\nHello there.\n`;
  assert.equal(markText(src, 'wrap'), src);
  assert.equal(markText(src, 'off'), src);
});

test('the names taken for Hebrew subtitle files: he, heb, hebrew and iw, with a flag or a number after; never another language, another kind of file or a trial file', () => {
  for (const n of ['Lumen Fall (2026).he.srt', 'Lumen Fall (2026).heb.srt', 'Lumen Fall (2026).HE.SRT', 'a.hebrew.srt', 'a.iw.srt', 'a.he.hi.srt', 'a.he.forced.srt', 'a.he.sdh.srt', 'a.he.cc.srt', 'a.he.2.srt', 'a.he.forced.2.srt', '.hack - S01E01.he.srt'])
    assert.equal(hebrewSrtName(n), true, n);
  for (const n of ['a.en.srt', 'What Did He.Say.en.srt', 'a.he.ass', 'a.he.vtt', 'a.srt', 'he.srt', 'a.he.srt.bak', '.a.he.srt.cineharbor-tmp', '._Lumen Fall (2026).he.srt', 'Lumen Fall (2026).trial-A-wrap.he.srt'])
    assert.equal(hebrewSrtName(n), false, n);
});

test('the rule’s number goes with the rule’s text: what the rule gives for a fixed sample is held against the number, so the rule cannot change without it (the memory of what was judged is kept by that number)', () => {
  // A sample with every kind of line the rule treats differently, marks built by their numbers.
  const c = (...codes: number[]) => String.fromCharCode(...codes);
  const sample = [
    `${c(0xfeff)}1`, T1, `- ${HELLO}`, `{\\an8}<i>${WHAT}</i>`, '', '2', T2, `${c(0x200f)}${HELLO}${c(0x200f)}`, `${c(0x202b)}${WHAT}`, `Plex 12.${c(0x202c)}`, '',
    '3', T1, `${c(0x2067)}${HELLO}${c(0x2069)}`, `${c(0x200e)}OK.`, c(0x200f), '', HELLO, '', '4', T2, `<font color="#fff">${HELLO} Plex 4K.</font>`, '1999',
  ].join('\r\n');
  // From rule 2: a file made for left-to-right players (end marks at the start of its lines), set right and put back.
  const flipped = ['1', T1, '.שלום לכולם', '?מה קרה -', '', '2', T2, '<i>...נו</i>', '.5 שקלים', 'OK.'].join('\n');
  const kept = new Map<string, string>();
  const flips = { get: (k: string) => kept.get(k) ?? null, put: (k: string, v: string) => void kept.set(k, v) };
  const wrapped = markText(flipped, 'wrap', flips);
  assert.ok(wrapped.includes(`${RLE}שלום לכולם.${PDF}`) && markText(wrapped, 'off', flips) === flipped);
  // From rule 3: a dialogue dash after a sentence's end mark goes to the line's start, in any file.
  const dashed = ['1', T1, 'מה קרה? -', 'אני הולך.-', 'אני חושב... -'].join('\n');
  // From rule 4: a line stored for left-to-right players inside a right file is set right by itself.
  const stray = ['1', T1, 'שלום לכולם.', '.מה קרה פה', '...ואז', '', '2', T2, 'מה קרה?', '.שלום -'].join('\n');
  const print = createHash('sha256').update(markText(sample, 'wrap', flips)).update('|').update(markText(sample, 'off', flips)).update('|').update(wrapped).update('|').update(markText(wrapped, 'off', flips)).update('|').update(markText(dashed, 'wrap', flips)).update(MARKS_RULE >= 4 ? `|${markText(stray, 'wrap', flips)}` : '').digest('hex').slice(0, 16);
  // One line for every number the rule ever had. A change of the rule's text: raise MARKS_RULE and add its line here.
  // (Rule 1's print was taken over the first sample alone, rule 2's without the dashed sample, rule 3's without the stray one.)
  const held: Record<number, string> = { 1: '5aae4bb809179ed1', 2: '7cf8ce475baba552', 3: '9498e929ad6fbf7a', 4: 'd03286c2dd4492c2' };
  assert.equal(held[MARKS_RULE], print, `the rule gives another text than rule ${MARKS_RULE} did: raise MARKS_RULE in engines/rtl.ts and add its print here`);
});
