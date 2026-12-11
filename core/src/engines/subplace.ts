/**
 * Where a subtitle file may be touched (docs/STATE-MACHINES.md 9.22, the guard): only under a library disk's own
 * Movies or TV folder, as Core itself knows those disks. The subtitle engine names paths (its lists, its history);
 * a path it names is not trusted to be in the library. Under the downloads folder lie the files of torrents that are
 * still being seeded: one changed byte there breaks a torrent's data, and on the private tracker that can cost the
 * account. So: "could not find out" means "do not" — a path that does not pass is not read, not written, not scanned.
 */
import path from 'node:path';
import { CORE_DISK_DIR, DISK_DOWNLOADS, LIBRARY } from '../stack/layout.ts';

/** Folders no subtitle is ever written under: a downloads folder (Main's, another disk's) and Core's own (docs 6.25). */
const NEVER = new Set<string>([LIBRARY.downloads, DISK_DOWNLOADS, CORE_DISK_DIR]);

/**
 * A path as the engines name it, when it is a plain absolute path: no `..`, no `.`, no empty part, and no part that
 * is the downloads folder's own name. A title or a file whose name merely begins with a dot (".hack") is a name like
 * any other. Null otherwise.
 */
export function plainEnginePath(p: unknown): string | null {
  if (typeof p !== 'string' || !p.startsWith('/') || p.includes('\0')) return null;
  const parts = p.slice(1).split('/');
  if (parts.length < 2 || parts.some((x) => x === '' || x === '.' || x === '..' || NEVER.has(x))) return null;
  return p;
}

/**
 * A place on the Mac is in the library: under `<a library disk's folder>/Movies` or `/TV`, and never under a folder
 * that bears the downloads folder's name. `roots`: the library's folders as Core's own settings name them (the main
 * one and every other library disk's).
 */
export function hostInLibrary(host: string, roots: string[]): boolean {
  if (!path.isAbsolute(host) || path.normalize(host) !== host) return false;
  for (const root of roots) {
    if (!root || !path.isAbsolute(root)) continue;
    const base = path.normalize(root).replace(/\/+$/, '');
    for (const sub of [LIBRARY.movies, LIBRARY.tv]) {
      const home = `${base}/${sub}/`;
      if (!host.startsWith(home)) continue;
      const rest = host.slice(home.length).split('/');
      if (rest.some((x) => x === '' || x === '.' || x === '..' || NEVER.has(x))) return false;
      return true;
    }
  }
  return false;
}

/**
 * The place on the Mac of a path the engines name, or null when it may not be touched: not a plain path, mapped to no
 * place, or a place that is not in the library. `hostPath` is Core's own mapping of the engines' mounts.
 */
export function libraryPlace(enginePath: unknown, parts: { hostPath: (p: string) => string | null; roots: () => string[] }): string | null {
  const plain = plainEnginePath(enginePath);
  if (!plain) return null;
  const host = parts.hostPath(plain);
  return host && hostInLibrary(host, parts.roots()) ? host : null;
}
