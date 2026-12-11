import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// GitHub lays out every paragraph, list and heading by its own first letter (it gives each dir="auto"),
// whatever the direction of the box around it. A Hebrew paragraph that opens with "CineHarbor" or "Plex" is
// therefore shown left-to-right, with its words out of order, and a list whose first item opens with "Mac"
// gets its bullets on the left. So in the Hebrew documents every paragraph, every list (its first item) and
// every heading opens with a Hebrew letter. Tables, quotes and code without a language get no direction of
// their own: they take it from the <div dir="rtl"> around the Hebrew text (which is why it is there), and code
// that must stay left-to-right sits in a <div dir="ltr">.
const root = path.resolve(import.meta.dirname, '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

const HEBREW = /[א-ת]/;
/** The first letter that has a direction: 'he', 'latin', or null when the text has none. */
function firstLetter(text: string): 'he' | 'latin' | null {
  // A right-to-left mark (typed, or as &rlm;) counts as Hebrew: it is what a browser looks at too.
  const m = text.replace(/&rlm;/g, '‏').match(/[A-Za-zא-ת‏]/);
  return !m ? null : /[A-Za-z]/.test(m[0]) ? 'latin' : 'he';
}

type Block = { line: number; kind: 'heading' | 'paragraph' | 'list'; text: string };

/**
 * The blocks of a Markdown text that GitHub gives a direction of their own — headings, paragraphs (also inside
 * a quote or a list item) and the first item of every list — as they stand inside its <div dir="rtl"> parts.
 * Table rows, fenced code and whatever sits in a <div dir="ltr"> are left out.
 */
export function blocksInRtl(markdown: string): Block[] {
  const out: Block[] = [];
  const divs: ('rtl' | 'ltr' | 'other')[] = [];
  const lists: number[] = []; // the indents of the lists that are open
  let fence: string | null = null;
  let blankBefore = true;
  let quoteBefore = false;
  markdown.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      return;
    }
    const open = t.match(/^<div\b[^>]*>/);
    if (open) {
      divs.push(/dir="rtl"/.test(t) ? 'rtl' : /dir="ltr"/.test(t) ? 'ltr' : 'other');
      lists.length = 0;
      blankBefore = true;
      return;
    }
    if (t === '</div>') {
      divs.pop();
      lists.length = 0;
      blankBefore = true;
      return;
    }
    const inRtl = divs.includes('rtl') && !divs.includes('ltr');
    const fenced = t.match(/^(```+|~~~+)/);
    if (fenced) {
      fence = fenced[1];
      // A fence at the margin (or left of an open list's text) ends that list: the next item starts a new one.
      while (lists.length && indent <= lists[lists.length - 1]) lists.pop();
      blankBefore = true;
      quoteBefore = false;
      return;
    }
    if (!t) {
      blankBefore = true;
      quoteBefore = false;
      return;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      lists.length = 0;
      blankBefore = true;
      return;
    }
    const add = (kind: Block['kind'], text: string) => inRtl && out.push({ line: i + 1, kind, text });
    const heading = t.match(/^#{1,6}\s+(.*)$/);
    const item = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (heading) {
      lists.length = 0;
      add('heading', heading[1]);
    } else if (t.startsWith('|')) {
      lists.length = 0; // a table row: its cells take the direction of the box around the table
    } else if (item) {
      while (lists.length && indent < lists[lists.length - 1]) lists.pop();
      if (!lists.length || indent > lists[lists.length - 1]) {
        lists.push(indent);
        add('list', item[2]);
      }
    } else if (t.startsWith('>')) {
      if (!quoteBefore) add('paragraph', t.replace(/^>\s*/, ''));
      quoteBefore = true;
      blankBefore = false;
      return;
    } else if (blankBefore) {
      // A paragraph at the margin ends the lists; an indented one belongs to the item above it.
      if (indent === 0) lists.length = 0;
      add('paragraph', t);
    }
    blankBefore = false;
    quoteBefore = false;
  });
  return out;
}

/** The blocks GitHub would lay out left-to-right: a heading that opens with a Latin letter, or Hebrew text that does. */
const wrongWay = (markdown: string) =>
  blocksInRtl(markdown).filter((b) => firstLetter(b.text) === 'latin' && (b.kind === 'heading' || HEBREW.test(b.text)));

test('a Hebrew paragraph, list or heading that opens with an English word is found; tables, code and left-to-right boxes are not', () => {
  const sample = [
    '# Title in English',
    '',
    'An English paragraph with one word in Hebrew: שלום.',
    '',
    '<div dir="rtl">',
    '',
    '## כותרת',
    '',
    'CineHarbor מוריד סרטים.',
    '',
    'בקצרה: CineHarbor מוריד סרטים.',
    'Plex בשורה שנייה של אותה פסקה.',
    '',
    '- Mac עם שבב של Apple.',
    '- דיסק.',
    '',
    '- חיפוש.',
    '- Plex מתעדכן (לא הפריט הראשון).',
    '  - VPN ברשימה פנימית.',
    '',
    '| Mac | CineHarbor רץ עליו |',
    '',
    '> OrbStack נשאר.',
    '',
    '1. עצור:',
    '',
    '```bash',
    'curl install.sh # הערה',
    '```',
    '',
    '2. Plex נשאר מותקן.',
    '',
    '### Plex',
    '',
    '<div dir="ltr">',
    '',
    'Output with a Hebrew word: שלום',
    '',
    '</div>',
    '',
    '&rlm;NordVPN הוא ספק.',
    '',
    '</div>',
    '',
    'Uninstall: see the "הסרה" section.',
  ].join('\n');
  assert.deepEqual(
    wrongWay(sample).map((b) => `${b.kind}: ${b.text}`),
    [
      'paragraph: CineHarbor מוריד סרטים.',
      'list: Mac עם שבב של Apple.',
      'list: VPN ברשימה פנימית.',
      'paragraph: OrbStack נשאר.',
      'list: Plex נשאר מותקן.',
      'heading: Plex',
    ],
  );
});

test('in the Hebrew documents every paragraph, list and heading opens with a Hebrew letter, so GitHub lays it out right-to-left', () => {
  for (const file of ['README.md', 'docs/MAC-SETUP-HE.md', 'docs/MOVE-MAC-HE.md']) {
    const text = read(file);
    assert.match(text, /<div dir="rtl">/, `${file}: the Hebrew text sits in a <div dir="rtl">`);
    const wrong = wrongWay(text).map((b) => `${file}:${b.line} (${b.kind}) ${b.text.slice(0, 70)}`);
    assert.deepEqual(wrong, [], 'these open with an English word: GitHub would show them left-to-right');
  }
});

/** The lines of the right-to-left parts of a Markdown text, outside fenced code and left-to-right boxes. */
function linesInRtl(markdown: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const divs: string[] = [];
  let fence: string | null = null;
  markdown.split('\n').forEach((raw, i) => {
    const t = raw.trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      return;
    }
    const fenced = t.match(/^(```+|~~~+)/);
    if (fenced) return void (fence = fenced[1]);
    if (/^<div\b[^>]*>$/.test(t)) return void divs.push(/dir="rtl"/.test(t) ? 'rtl' : /dir="ltr"/.test(t) ? 'ltr' : 'other');
    if (t === '</div>') return void divs.pop();
    if (divs.includes('rtl') && !divs.includes('ltr')) out.push({ line: i + 1, text: raw });
  });
  return out;
}

// Inside a Hebrew sentence a path such as ~/Library/Logs or /Users/Shared is drawn with its first sign at the
// wrong end ("Library/Logs/~"), and one that holds a Hebrew word (/Volumes/<שם הדיסק>/CineHarbor) with its
// parts in reverse order. A <span dir="ltr"> around the code keeps it as it is typed.
test('in the Hebrew documents a path or a command inside a sentence keeps its own left-to-right order', () => {
  // The public copy's README is Hebrew too (in the owner's tree it waits in docs/public; the copy has it as README.md).
  const publicReadme = fs.existsSync(path.join(root, 'docs', 'public', 'README.md')) ? ['docs/public/README.md'] : [];
  for (const file of ['README.md', 'docs/MAC-SETUP-HE.md', 'docs/MOVE-MAC-HE.md', ...publicReadme]) {
    const loose: string[] = [];
    for (const { line, text } of linesInRtl(read(file))) {
      for (const m of text.matchAll(/`([^`]+)`/g)) {
        const code = m[1];
        const latin = /[A-Za-z0-9]/.test(code);
        const sign = !/^[A-Za-z0-9]/.test(code) || !/[A-Za-z0-9]$/.test(code);
        if (!latin || !(sign || HEBREW.test(code))) continue;
        const before = text.slice(0, m.index);
        const after = text.slice(m.index! + m[0].length);
        if (!before.endsWith('<span dir="ltr">') || !after.startsWith('</span>')) loose.push(`${file}:${line} \`${code}\``);
      }
    }
    // An address that ends with a slash has the same trouble: the slash is drawn in front of it.
    for (const { line, text } of linesInRtl(read(file))) {
      for (const m of text.matchAll(/https?:\/\/[^\s<>)*`]*\/(?=[\s*.,)<]|$)/g)) {
        if (!text.slice(0, m.index).endsWith('<span dir="ltr">')) loose.push(`${file}:${line} ${m[0]}`);
      }
    }
    assert.deepEqual(loose, [], 'wrap each in <span dir="ltr">…</span>');
  }
});

// "System Settings ← Energy" is read left to right, so its arrow must point right; a path of Hebrew names
// ("הגדרות ← עדכונים") is read right to left and keeps ←.
test('in the Hebrew documents a menu path of English names points the way it is read', () => {
  for (const file of ['README.md', 'docs/MAC-SETUP-HE.md', 'docs/MOVE-MAC-HE.md']) {
    const wrong = linesInRtl(read(file))
      .filter(({ text }) => /[A-Za-z][*]*\s*←\s*[*]*[A-Za-z]/.test(text))
      .map(({ line, text }) => `${file}:${line} ${text.match(/.{0,25}[A-Za-z][*]*\s*←\s*[*]*[A-Za-z].{0,20}/)![0]}`);
    assert.deepEqual(wrong, [], 'between two English names the arrow is →');
  }
});

test('the setup guide is right-to-left from its first line to its last', () => {
  const lines = read('docs/MAC-SETUP-HE.md').trimEnd().split('\n');
  assert.equal(lines[0], '<div dir="rtl">', 'the guide opens its right-to-left box on the first line');
  assert.equal(lines[lines.length - 1], '</div>', 'and closes it on the last');
  // A table outside the box would be laid out left-to-right: every table row is inside it.
  assert.ok(blocksInRtl(lines.join('\n')).length > 50, 'the text of the guide is inside the box');
});

test('the README speaks English first, then Hebrew, and the Hebrew part is right-to-left', () => {
  const text = read('README.md');
  const rtl = text.indexOf('<div dir="rtl">');
  const firstHebrewLine = text.split('\n').findIndex((l) => HEBREW.test(l) && !/^\[.*\]\(#/.test(l.trim()));
  const boxLine = text.slice(0, rtl).split('\n').length - 1;
  assert.ok(rtl > 0 && /## What it does/.test(text.slice(0, rtl)), 'the English part comes before the Hebrew box');
  assert.ok(firstHebrewLine > boxLine, `Hebrew text before the right-to-left box (line ${firstHebrewLine + 1})`);
});
