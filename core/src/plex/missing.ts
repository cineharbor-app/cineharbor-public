/**
 * For the report: what Plex holds that is not on the disk now. For each Plex library CineHarbor uses, how many files
 * Plex holds, how many of them are not on the disk and why ("the disk is not connected", "the folder is not there",
 * "the folder is there, the file is not" — and of these, in how many the folder holds another video file that Plex does
 * not hold: a file that was replaced), and how many items have more than one version. Then the three items with the
 * most missing files. Counts only: no title and no path. Nothing in Plex is changed.
 *
 * The Mac's side (whether a disk is connected, whether a path is there, what a folder holds) is reached through
 * members the tests replace. A disk that is not connected is never looked into (its path would be an empty folder
 * on the Mac's own disk). Limits, so the section keeps to the 45 s every section of the report has: the read of the
 * libraries 25 s in all (the list of libraries included; the libraries side by side), the look at the disk 15 s in
 * all, then "looked at N of M". A library that did not answer is said by the kind of failure only (a status, a
 * timeout, no answer): Plex's own error text can hold a path.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PlexClient, PlexSection } from './plex.ts';
import { covers, failureKind } from './plex.ts';
import { volumeMounted } from '../system/disks.ts';

const VIDEO = /\.(mkv|mp4|m4v|avi|mov|ts|m2ts|wmv|mpg|mpeg|webm)$/i;
type Why = 'away' | 'noFolder' | 'noFile';
type Count = { files: number; away: number; noFolder: number; noFile: number; replaced: number; versions: number };

export class PlexMissing {
  constructor(
    private plex: Pick<PlexClient, 'sections' | 'libraryFiles'>,
    /** CineHarbor's Movies and TV folders on every library disk. */
    private folders: { movie: string; show: string }[],
  ) {}
  // The Mac's side and the limits (replaced by the tests).
  mounted = (p: string) => volumeMounted(p);
  exists = (p: string) => fs.promises.access(p).then(
    () => true,
    () => false,
  );
  list = (dir: string): Promise<string[] | null> => fs.promises.readdir(dir).catch(() => null);
  readLimitMs = 25_000;
  diskLimitMs = 15_000;
  /** The clock both limits are measured on (a test sets its own, so a busy machine changes nothing there). */
  now = () => Date.now();

  async section(): Promise<string> {
    const ours = (s: PlexSection) => (s.type === 'movie' || s.type === 'show') && this.folders.some((f) => s.locations.some((l) => covers(l, s.type === 'movie' ? f.movie : f.show)));
    const readFrom = this.now();
    let all: PlexSection[];
    try {
      all = await this.plex.sections();
    } catch (err) {
      return `Plex did not answer (${failureKind(err)})`;
    }
    const sections = all.filter(ours);
    // What is left of the read's 25 s for the libraries themselves.
    const libLimit = Math.max(1, this.readLimitMs - (this.now() - readFrom));
    if (!sections.length) return 'No Plex library holds CineHarbor\'s folders.';
    // The libraries are read side by side, each with its own limit: one that does not answer stops nothing.
    const read = await Promise.all(
      sections.map((s) =>
        this.plex.libraryFiles(s.key, s.type === 'movie' ? 1 : 4, libLimit).then(
          (items) => ({ s, items, error: null as string | null }),
          (err) => ({ s, items: [], error: failureKind(err) }),
        ),
      ),
    );
    type File = { lib: string; item: string; kind: 'film' | 'show'; file: string };
    const files: File[] = [];
    const counts = new Map<string, Count>();
    const held = new Set<string>();
    for (const r of read) {
      const c: Count = { files: 0, away: 0, noFolder: 0, noFile: 0, replaced: 0, versions: 0 };
      counts.set(r.s.key, c);
      for (const it of r.items) {
        if ((it.Media ?? []).length > 1) c.versions++;
        const item = r.s.type === 'show' ? `show ${it.grandparentRatingKey ?? it.ratingKey}` : `film ${it.ratingKey}`;
        for (const m of it.Media ?? [])
          for (const p of m.Part ?? []) {
            if (!p.file) continue;
            c.files++;
            held.add(p.file);
            files.push({ lib: r.s.key, item, kind: r.s.type === 'show' ? 'show' : 'film', file: p.file });
          }
      }
    }

    // The look at the disk: 15 s in all (`diskLimitMs`). Each answer is waited for only as long as is left.
    const started = this.now();
    const left = () => this.diskLimitMs - (this.now() - started);
    const inTime = async <T>(p: Promise<T>): Promise<T | 'late'> => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([p, new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(0, left()))))]).finally(() => clearTimeout(timer));
    };
    const mountedOf = new Map<string, boolean>();
    const folderThere = new Map<string, boolean>();
    const listed = new Map<string, string[] | null>();
    const perItem = new Map<string, { kind: 'film' | 'show'; missing: number; total: number; order: number }>();
    for (const f of files) {
      const it = perItem.get(f.item) ?? { kind: f.kind, missing: 0, total: 0, order: perItem.size };
      it.total++;
      perItem.set(f.item, it);
    }
    let looked = 0;
    const why = async (file: string): Promise<Why | null | 'late'> => {
      const vol = /^\/Volumes\/[^/]+/.exec(file)?.[0] ?? '/';
      if (!mountedOf.has(vol)) mountedOf.set(vol, this.mounted(file));
      if (!mountedOf.get(vol)) return 'away';
      const dir = path.dirname(file);
      if (!folderThere.has(dir)) {
        const there = await inTime(this.exists(dir));
        if (there === 'late') return 'late';
        folderThere.set(dir, there);
      }
      if (!folderThere.get(dir)) return 'noFolder';
      const here = await inTime(this.exists(file));
      if (here === 'late') return 'late';
      return here ? null : 'noFile';
    };
    for (const f of files) {
      if (left() <= 0) break;
      const w = await why(f.file);
      if (w === 'late') break;
      looked++;
      if (!w) continue;
      const c = counts.get(f.lib)!;
      c[w]++;
      perItem.get(f.item)!.missing++;
      if (w === 'noFile') {
        const dir = path.dirname(f.file);
        if (!listed.has(dir)) {
          const names = await inTime(this.list(dir));
          if (names === 'late') break;
          listed.set(dir, names);
        }
        // Another video file there that Plex does not hold: the file was most likely replaced.
        if ((listed.get(dir) ?? []).some((n) => VIDEO.test(n) && !held.has(path.join(dir, n)))) c.replaced++;
      }
    }

    const out = read.map((r) => {
      const name = `Library ${r.s.key} (${r.s.type === 'movie' ? 'films' : 'shows'})`;
      if (r.error) return `${name}: Plex did not answer (${r.error})`;
      const c = counts.get(r.s.key)!;
      const missing = c.away + c.noFolder + c.noFile;
      return `${name}: ${c.files} file(s) in Plex; ${missing} not on the disk now: ${c.away} the disk is not connected, ${c.noFolder} the folder is not there, ${c.noFile} the folder is there and the file is not (${c.replaced} of them with another video file in the folder); ${c.versions} item(s) with more than one version`;
    });
    out.push(`Looked at ${looked} of ${files.length} file(s) on the disk${looked < files.length ? ` (the look stops after ${Math.round(this.diskLimitMs / 1000)} s; the counts above are of the files looked at)` : ''}.`);
    const top = [...perItem.values()]
      .filter((x) => x.missing)
      .sort((a, b) => b.missing - a.missing || b.total - a.total || a.order - b.order)
      .slice(0, 3)
      .map((x) => `a ${x.kind}, ${x.missing} of ${x.total} file(s)`);
    out.push(`The items with the most missing files: ${top.length ? top.join('; ') : 'none'}`);
    return out.join('\n');
  }
}
