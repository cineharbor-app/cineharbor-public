import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanCue, cleanHebrewCue, cleanLine, fixWord, known, noCounts } from '../src/engines/ocrclean.ts';

const line = (s: string) => cleanLine(s, noCounts());

test('a lone stick is the pronoun I, also before its apostrophe', () => {
  for (const [read, want] of [
    ['| know.', 'I know.'],
    ['l know.', 'I know.'],
    ['1 know.', 'I know.'],
    ["l'm here.", "I'm here."],
    ["|'ll go.", "I'll go."],
    ["1've seen it.", "I've seen it."],
    ["l'd rather not.", "I'd rather not."],
    ['- | said no.', '- I said no.'],
  ])
    assert.equal(line(read), want, read);
});

test('l, I and 1 read for one another inside a word become the word of the list', () => {
  for (const [read, want] of [
    ['Iittle', 'little'],
    ['wiIl', 'will'],
    ['lt', 'It'],
    ['lf', 'If'],
    ['ln', 'In'],
    ["lt's", "It's"],
    ['he1p', 'help'],
    ['sti11', 'still'],
    ['Wel1', 'Well'],
    ['caIIed', 'called'],
    ['Iater', 'later'],
    ['lsland', 'Island'],
    ['beautifuI', 'beautiful'],
  ])
    assert.equal(fixWord(read), want, read);
});

test('0 and O read for one another: a number stays a number, a word becomes a word', () => {
  for (const [read, want] of [
    ['1O', '10'],
    ['2O', '20'],
    ['l99O', '1990'],
    ['1O:3O', '10:30'],
    ['3OO', '300'],
    ['g0', 'go'],
    ['n0', 'no'],
    ['c0me', 'come'],
    ['0kay', 'okay'],
    ['N0', 'No'],
    ['d0n\'t', "don't"],
    ['1984', '1984'],
    ['007', '007'],
  ])
    assert.equal(fixWord(read), want, read);
});

test('a word read right is never changed, also when a lookalike would make another word', () => {
  for (const w of ['ill', 'Ill', 'oil', 'old', 'lone', 'one', 'boll', 'Hello', 'I', 'a', 'Jack', "isn't", "Sarah's"]) assert.equal(fixWord(w), w, w);
});

test('a digit or a stick inside a word that is in no list is still a letter (a name)', () => {
  assert.equal(fixWord('Zarn0va'), 'Zarnova');
  assert.equal(fixWord('Ke1dor'), 'Keldor');
  assert.equal(fixWord('0RVAK'), 'ORVAK');
  // No lookalike at all: left as read.
  assert.equal(fixWord('Quorvath'), 'Quorvath');
});

test('apostrophes split off, lost, or read as a double quote are put back', () => {
  for (const [read, want] of [
    ["don ' t", "don't"],
    ["don 't", "don't"],
    ["don' t", "don't"],
    ['don t', "don't"],
    ['Don t go.', "Don't go."],
    ["can 't", "can't"],
    ['it s fine', "it's fine"],
    ["That 's it.", "That's it."],
    ['I m here', "I'm here"],
    ['l m here', "I'm here"],
    ['you re late', "you're late"],
    ['They ll see.', "They'll see."],
    ['we ve won', "we've won"],
    ['don"t', "don't"],
    ['Let s go.', "Let's go."],
  ])
    assert.equal(line(read), want, read);
  // Not every "s" or "t" after a word is an apostrophe's.
  assert.equal(line('plan B and plan t'), 'plan B and plan t');
  assert.equal(line('the dogs s'), 'the dogs s');
});

test('curly quotes and apostrophes become plain ones, and two apostrophes a double quote', () => {
  assert.equal(line('It’s “fine”.'), 'It\'s "fine".');
  assert.equal(line("He said ''run''."), 'He said "run".');
  assert.equal(line('Don´t.'), "Don't.");
});

test('italic marks and their misreadings are taken out', () => {
  assert.equal(line('<i>Where are you?</i>'), 'Where are you?');
  assert.equal(line('<l>Where are you?</l>'), 'Where are you?');
  assert.equal(line('</ i>Over here.'), 'Over here.');
});

test('spaces before marks and a speaker\'s dash are set right', () => {
  assert.equal(line('Wait , what ?'), 'Wait, what?');
  assert.equal(line('-Where are you going?'), '- Where are you going?');
  assert.equal(line('( quietly ) Yes .'), '(quietly) Yes.');
  assert.equal(line('Help|'), 'Help!');
});

test('a word broken over two lines with a hyphen is joined when the whole is a word, and kept when not', () => {
  assert.deepEqual(cleanCue(['We have no every-', 'thing left here'], noCounts()), ['We have no everything', 'left here']);
  assert.deepEqual(cleanCue(['It is a well-', 'known place'], noCounts()), ['It is a well-', 'known place']);
});

test('sound notes and lines with no letter are left out, and counted', () => {
  const c = noCounts();
  assert.deepEqual(cleanCue(['[DOOR CLOSES]', '- Who is it?'], c), ['- Who is it?']);
  assert.deepEqual(cleanCue(['(sighs)'], c), []);
  assert.deepEqual(cleanCue(['~ —', '.'], c), []);
  assert.deepEqual(cleanCue(['[sighs] Fine.'], c), ['Fine.']);
  assert.deepEqual(cleanCue(['# Over the sea #'], c), ['Over the sea']);
  assert.equal(c.dropped, 5);
});

test('the counts say how many words were read, how many were mended, and how many are in no list', () => {
  const c = noCounts();
  cleanCue(['| don t know Zarnova.', 'lt is Iate.'], c);
  // I, don't, know, Zarnova, It, is, late = 7 words; mended: "|", "don t", "lt", "Iate"; not in a list: Zarnova.
  assert.equal(c.words, 7);
  assert.equal(c.fixed, 4);
  assert.equal(c.unknown, 1);
});

test('the word list knows the forms a subtitle has: possessives, plurals\' apostrophes, a dropped g, hyphenated words', () => {
  for (const w of ["captain's", "brothers'", "nothin'", 'well-known', 'okay', "won't", "y'all"]) assert.ok(known(w), w);
  for (const w of ['Iittle', 'zxqv', 'he1p']) assert.ok(!known(w), w);
});

test('Hebrew read from pictures never goes through the English word rules: it is trimmed, and notes, music signs and lines with no letter are left out', () => {
  const c = noCounts();
  const out = cleanHebrewCue(['  -שלום ,  מה   שלומך ?  ', '[מוזיקה]', '♪ ♪', '|', '', '\u200fאני בסדר.\u200e'], c);
  // The words as read (no English list decides anything), the spaces before the marks taken out, the speaker's dash set apart.
  assert.deepEqual(out, ['- שלום, מה שלומך?', 'אני בסדר.']);
  assert.equal(c.dropped, 3, 'a note in brackets, the music signs and a lone stick');
  assert.equal(c.words, 5);
  assert.equal(c.unknown, 0, 'there is no Hebrew list: nothing is said as unknown');
  // Names and English words inside a Hebrew line stay as read (an "l" is not made an "I" here).
  assert.deepEqual(cleanHebrewCue(['ראיתי את l ב-NYC'], noCounts()), ['ראיתי את l ב-NYC']);
  // The English clean-up would have left out every Hebrew line: the reason a Hebrew reading has its own.
  assert.deepEqual(cleanCue(['שלום'], noCounts()), []);
});
