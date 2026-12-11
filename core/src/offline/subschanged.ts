/**
 * Every change of a subtitle file through CineHarbor ends in one call (the subtitle routes' `scanFolder`: a step, a
 * re-time that moved the file, a download, a translation, a delete), with the folder as the engines name it. Here the
 * offline copies of that folder are told, as the Mac names it, so they look at their subtitle files at the next round
 * and not at the half-hour look (the owner, 9 December 2026: a Hebrew file re-timed on the Mac must reach the copy on
 * the phone soon). Told before the scan and once more after it: the scan first tidies the Hebrew files' direction
 * marks, which may wait its turn and may write a file again.
 */
export interface SubsChangedParts {
  /** The tidy of the folder's Hebrew files and Plex's scan of it (routes/submarks.ts `fixAndScan`). */
  scan: (kind: 'movie' | 'tv', containerFolder: string, writerDone: boolean) => Promise<unknown>;
  /** The main library folder on the Mac; none set: no place can be named, and nothing is told. */
  libraryRoot: () => string | null | undefined;
  /** A path as the engines see it, as the Mac names it (notify/imports.ts `toHostPath`). */
  toHost: (containerPath: string, libraryRoot: string) => string;
  /** The offline copies, once they are made (null before that). */
  copies: () => { subsChangedIn: (hostFolder: string) => number } | null;
  log: (m: string) => void;
}

export function scanAndTellCopies(p: SubsChangedParts) {
  const tell = (containerFolder: string) => {
    try {
      const root = p.libraryRoot();
      const copies = p.copies();
      if (root && copies) copies.subsChangedIn(p.toHost(containerFolder, root));
    } catch (err) {
      // Only sooner news for the phones: the half-hour look finds the file all the same.
      p.log(`Offline copies: a changed subtitle file was not told (${err instanceof Error ? err.message : err})`);
    }
  };
  return async (kind: 'movie' | 'tv', containerFolder: string, writerDone?: boolean): Promise<void> => {
    tell(containerFolder);
    try {
      await p.scan(kind, containerFolder, writerDone === true);
    } finally {
      tell(containerFolder);
    }
  };
}
