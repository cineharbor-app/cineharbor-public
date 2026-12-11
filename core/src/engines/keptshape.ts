import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * The shape of each page answer that is kept on disk across a restart (engines/keptdisk.ts).
 *
 * Core restarts at every update, several times a day: that is the restart the kept answers are for. An answer written
 * by the version before is brought back by the new one, and read by the new page; it is only right while the answer
 * has the same shape. So each route has a shape number, written into its files: a file whose number is not the
 * route's now is dropped at the start (that route's files only), and the page waits for the engines as before.
 *
 * A number that is not bumped when the answer changes would hand the new page an answer it cannot read. So next to
 * it is the fingerprint of the TypeScript declarations of that answer (the page's own types in the web, and Core's
 * where it declares one), and a test (`keptshape.test.ts`) fails when the declarations no longer give it: "the answer
 * of <route> changed shape: bump its shape number and update the fingerprint". A comment or a blank line changes no
 * fingerprint; a field added, removed or retyped does.
 *
 * Types are named `<file from the repository's root>#<Name>`; the types they use that are declared in the same file,
 * or imported from another file of the repository, are taken in too. Core's own type is the one written to disk: for
 * the lists that is the route's wrapper (`{ list, notKnown }`, `{ list, heard }`), not the list the page gets.
 */
export const KEPT_SHAPES: Record<string, { shape: number; types: string[]; fingerprint: string }> = {
  'GET /api/activity': { shape: 11, types: ['web/src/api.ts#ActivityAnswer'], fingerprint: '78fe2a7ddeab8535' },
  'GET /api/library/:kind': { shape: 1, types: ['web/src/api.ts#LibraryItem', 'core/src/routes/library.ts#LibraryListKept'], fingerprint: 'a1a49b18e51fad4c' },
  'GET /api/movie/:id': { shape: 1, types: ['web/src/api.ts#MovieDetail', 'core/src/routes/library.ts#LibraryItem'], fingerprint: 'bb42c38d3e806bb2' },
  'GET /api/show/:id': { shape: 1, types: ['web/src/api.ts#ShowDetail', 'core/src/routes/library.ts#LibraryItem'], fingerprint: '48e976eed2009207' },
  'GET /api/plex/history': { shape: 1, types: ['web/src/pages/WatchedPage.tsx#Watched', 'core/src/routes/plex.ts#HistoryKept'], fingerprint: 'c768719a2b834a09' },
};

/** The shape number of each kept route, as the files carry it. */
export const keptShapeNumbers = (): Record<string, number> => Object.fromEntries(Object.entries(KEPT_SHAPES).map(([r, s]) => [r, s.shape]));

/** A file's text without its comments (a type's words in quotes have none of `//` or `/*` in them here). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/** The text of the declaration of `name` in `text` (an interface or a type alias), or null when there is none. */
export function declarationOf(text: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(interface|type)\\s+${name}\\b`).exec(text);
  if (!m) return null;
  const start = m.index;
  let depth = 0;
  for (let i = start + m[0].length; i < text.length; i++) {
    const c = text[i];
    if (c === '=' && text[i + 1] === '>') {
      i++;
      continue;
    }
    if ('{[(<'.includes(c)) depth++;
    else if ('}])>'.includes(c)) {
      depth--;
      // An interface ends with its body.
      if (depth === 0 && c === '}' && m[1] === 'interface') return text.slice(start, i + 1);
    } else if (depth === 0 && m[1] === 'type') {
      if (c === ';') return text.slice(start, i + 1);
      // A type alias that ends at its line (no `;`): the next line does not go on with it.
      if (c === '\n') {
        const rest = text.slice(i + 1).trimStart();
        const line = text.slice(start, i).trimEnd();
        if (!/[=|&,]$/.test(line) && !/^[|&]/.test(rest)) return text.slice(start, i);
      }
    }
  }
  return null;
}

/** The relative file `name` is imported from in `text`, if it is. */
function importedFrom(text: string, name: string): string | null {
  for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(\.[^']+)'/g)) {
    if (m[1].split(',').some((p) => p.replace(/^\s*type\s+/, '').trim().split(/\s+as\s+/).pop() === name)) return m[2];
  }
  return null;
}

/** The fingerprint of the declarations `types` (and those they use from the same files), from `root`. */
export function fingerprintOf(types: string[], root: string): string {
  const files = new Map<string, string>();
  const read = (file: string) => {
    if (!files.has(file)) files.set(file, withoutComments(fs.readFileSync(path.join(root, file), 'utf8')));
    return files.get(file)!;
  };
  const seen = new Map<string, string>();
  const take = (file: string, name: string) => {
    const id = `${file}#${name}`;
    if (seen.has(id)) return;
    const decl = declarationOf(read(file), name);
    if (decl === null) throw new Error(`${id}: no such interface or type`);
    const norm = decl.replace(/\s+/g, ' ').replace(/^ /, '').replace(/ ?([{}()[\]<>;:,|&=?]) ?/g, '$1');
    seen.set(id, norm);
    for (const used of new Set(norm.match(/\b[A-Z][A-Za-z0-9]*\b/g) ?? [])) {
      if (used === name) continue;
      if (declarationOf(read(file), used) !== null) take(file, used);
      else {
        // Imported from a file of the repository (`import type { TitleFacts } from './facts.ts'`): followed there.
        const from = importedFrom(read(file), used);
        if (from) take(path.posix.join(path.posix.dirname(file), from), used);
      }
    }
  };
  for (const t of types) {
    const [file, name] = t.split('#');
    take(file, name);
  }
  const all = [...seen].sort(([a], [b]) => a.localeCompare(b)).map(([id, d]) => `${id}\n${d}`).join('\n');
  return createHash('sha256').update(all).digest('hex').slice(0, 16);
}
