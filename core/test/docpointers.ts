// What a state-machines document points at, and whether it is there: the source files it names and the regression
// tests it quotes. docs.test.ts checks docs/STATE-MACHINES.md this way; a site's own document (docs/sites/<site>/,
// its own folder) is checked with these, from the site's own tests.
import fs from 'node:fs';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '..', '..');
const android = 'android/app/src/main/java/app/cineharbor/android';
/** Where a file named in a document may live (most are named relative to core/src). */
const homes = ['', 'core/src', 'core', 'web/src', 'web', android, 'android/app/src/main', 'android'];
const exists = (p: string) => homes.some((h) => fs.existsSync(path.join(root, h, p)));

/** A bare file name (`quietall.ts`) is looked for anywhere under the source folders. */
function findByName(name: string): boolean {
  const walk = (dir: string): boolean => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'public', 'build'].includes(e.name) || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory() ? walk(p) : e.name === name) return true;
    }
    return false;
  };
  return ['core/src', 'core/test', 'web/src', 'android/app/src', 'scripts', 'tools', '.github/workflows'].some((d) => fs.existsSync(path.join(root, d)) && walk(path.join(root, d)));
}

/** Every source file's text under core/src, for a file name only the code writes (`'idler.js'`). */
let coreSrc: string | undefined;
function writtenByCode(name: string): boolean {
  if (coreSrc === undefined) {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) out.push(fs.readFileSync(p, 'utf8'));
      }
    };
    walk(path.join(root, 'core', 'src'));
    coreSrc = out.join('\n');
  }
  return coreSrc.includes(`'${name}'`);
}

/** The source files a document names in back-ticks that are not in the repository. */
export function missingFiles(doc: string): string[] {
  const named = new Set<string>();
  for (const m of doc.matchAll(/`([\w@./-]+\.(?:tsx?|kt|mjs|cjs|sh|yml))`/g)) named.add(m[1]);
  return [...named].filter((p) => !exists(p) && !exists(path.basename(p)) && !findByName(path.basename(p)) && !writtenByCode(path.basename(p)));
}

/** Every test's name in these test files (`test('…'` and the driving tests' `drive('…'`). */
export function testNames(dirs = ['core/test', 'tools/publish', 'tools/shots/drive', 'tools/shots/sites']): string[] {
  const norm = (x: string) => x.replaceAll('’', "'").replace(/\s+/g, ' ');
  const names: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.test\.(ts|mjs)$/.test(e.name)) {
        for (const m of fs.readFileSync(p, 'utf8').matchAll(/\b(?:test|drive)\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) names.push(norm(m[2].replace(/\\(['"`])/g, '$1')));
      }
    }
  };
  for (const d of dirs) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
  return names;
}

/**
 * The regression tests a document quotes as evidence (test: "…" / Tests: `file` "…", "…") that no test has: the same
 * reading as docs.test.ts. Also how many were quoted.
 */
export function missingTests(doc: string, names = testNames()): { missing: string[]; quoted: number } {
  const norm = (x: string) => x.replaceAll('’', "'").replace(/\s+/g, ' ');
  const flat = doc.replace(/\n[ \t]+/g, ' ').replace(/\\"/g, '"');
  const missing: string[] = [];
  let quoted = 0;
  for (const line of flat.split('\n')) {
    for (const start of line.matchAll(/\btests?:\s*/gi)) {
      let rest = line.slice(start.index + start[0].length);
      for (;;) {
        rest = rest.replace(/^`[^`]+`\s*/, '');
        if (!rest.startsWith('"')) break;
        const body = norm(rest.slice(1));
        let end = -1;
        for (let i = body.indexOf('"'); i >= 0 && i <= 400; i = body.indexOf('"', i + 1)) {
          const piece = body.slice(0, i).replace(/…$/, '').trim();
          if (piece.length >= 8 && names.some((n) => n.includes(piece))) end = i;
        }
        if (end < 0) {
          missing.push(body.slice(0, 90));
          break;
        }
        quoted++;
        rest = body.slice(end + 1).replace(/^\s*(?:[,;]|and\b)?\s*/, '');
      }
    }
  }
  return { missing, quoted };
}
