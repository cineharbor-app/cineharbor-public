import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { missingFiles, root } from './docpointers.ts';

// The documents every copy of CineHarbor has: its README, the setup guide, AGENTS.md and the short state-machines
// document. A document that points at things that are gone misleads whoever reads it next (a person or a coding agent).

// The owner's tree holds the public copy's README at docs/public/README.md; the snapshot puts it at the top of the copy, as
// its README.md, and leaves no docs/public folder there (its structure check refuses one). So: that file there means
// the owner's tree, its absence the public copy.
const publicReadmeInTree = path.join(root, 'docs', 'public', 'README.md');
const inPublicCopy = !fs.existsSync(publicReadmeInTree);
const publicReadme = () => fs.readFileSync(inPublicCopy ? path.join(root, 'README.md') : publicReadmeInTree, 'utf8');

test('the public README has no Release section and no release steps (approved so by the owner, 9 Dec 2026)', () => {
  // The public copy has no release pipeline: its README does not speak of releasing at all.
  const readme = publicReadme();
  assert.match(readme, /^# CineHarbor\n/, 'the public README was found');
  assert.doesNotMatch(readme, /^#{2,3} Release\b/m);
  assert.doesNotMatch(readme, /git push|refs\/heads|release:prep|`release` branch|`stable` branch/);
});

test('the READMEs and the setup guide tell a new install to get Docker Desktop, and never recommend OrbStack', () => {
  // The owner removed OrbStack (9 and 10 Dec 2026): the installer installs none, and asks for Docker Desktop. Core
  // reads OrbStack only to move a Mac still on it to Docker Desktop (stack/hostswitch.ts).
  const files: [string, string][] = [['public README', publicReadme()], ['docs/MAC-SETUP-HE.md', fs.readFileSync(path.join(root, 'docs', 'MAC-SETUP-HE.md'), 'utf8')]];
  if (!inPublicCopy) files.push(['README.md', fs.readFileSync(path.join(root, 'README.md'), 'utf8')]);
  for (const [name, text] of files) {
    assert.match(text, /Docker Desktop/, `${name} names Docker Desktop`);
    assert.doesNotMatch(text, /orbstack/i, `${name} names no OrbStack`);
  }
});

test("the screen's words name no OrbStack: a Mac still on it is told by the program names Core sends", () => {
  // 10 Dec 2026, the owner: "remove OrbStack entirely: code, the switch button, the words". Once nothing runs on it, no
  // word on any screen may name it; while a Mac still runs its engines there, Core sends the names (`from`, `to`).
  const words = ['en.ts', 'he.ts'].map((f) => fs.readFileSync(path.join(root, 'web', 'src', 'i18n', f), 'utf8'));
  for (const text of words) assert.doesNotMatch(text, /orbstack/i);
  // Nor is there a button that switches the program any more.
  const panel = fs.readFileSync(path.join(root, 'web', 'src', 'components', 'HostPanel.tsx'), 'utf8');
  assert.doesNotMatch(panel, /switchHost|switchTo|switchBack/);
});

// The short state-machines document is docs/STATE-MACHINES.md of the public copy; in the owner's tree, where that path
// holds the long document, it waits at docs/public/docs/STATE-MACHINES.md.
const shortDoc = () => fs.readFileSync(path.join(root, ...(inPublicCopy ? ['docs'] : ['docs', 'public', 'docs']), 'STATE-MACHINES.md'), 'utf8');

test('AGENTS.md points only at documents that are there', () => {
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const named = [...agents.matchAll(/`((?:docs|tools|scripts|core|web)\/[\w./-]+\.(?:md|json|ts|mjs|sh))`/g)].map((m) => m[1]);
  assert.ok(named.includes('docs/STATE-MACHINES.md') && named.includes('docs/ARCHITECTURE.md'));
  assert.deepEqual([...new Set(named)].filter((p) => !fs.existsSync(path.join(root, p))), []);
});

test('the short state-machines document names only files that are there, and its links land on its headings', () => {
  const doc = shortDoc();
  assert.match(doc, /^# CineHarbor — state machines, in short\n/);
  assert.deepEqual(missingFiles(doc), []);
  const anchors = new Set([...doc.matchAll(/^#{1,6} +(.+?) *$/gm)].map((m) => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-')));
  assert.deepEqual([...doc.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1]).filter((a) => !anchors.has(a)), []);
  assert.ok(doc.split('\n').length < 200, 'it stays short');
});

test('the short state-machines document gives the eight rules as AGENTS.md does', () => {
  const rules = (text: string) => [...text.matchAll(/^(\d)\. (.+?)(?=\n\d\. |\n\n|\n?$)/gms)].map((m) => `${m[1]}. ${m[2].replace(/\s+/g, ' ').trim()}`);
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const inAgents = rules(agents.split('## Rules that keep the state machines sound')[1].split('\n## ')[0]);
  const inDoc = rules(shortDoc().split('## The eight rules')[1].split('\n## ')[0]);
  assert.equal(inAgents.length, 8);
  assert.deepEqual(inDoc, inAgents);
});

test('the short state-machines document tells nothing of one home or of a private site\'s own rules', () => {
  const doc = shortDoc();
  assert.doesNotMatch(doc, /living room|bedroom|HDMI|\b\d+ ?(TB|GB)\b|\b20\d\d-\d\d-\d\d\b/i);
  // No rule of any site: no count of hours or minutes, no route of a site's own. (The snapshot's own checks refuse the rest.)
  assert.doesNotMatch(doc, /\/api\/(?!state\b)|\b\d+ (hours|minutes)\b/i);
});
