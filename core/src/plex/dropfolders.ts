/**
 * Takes the folders of one disk out of every Plex library: when a library disk is removed ("Remove from library"), and
 * from the erase sheet ("Remove it from Plex") for a disk that is not a library disk.
 *
 * Why (the owner, Nov 23): removing a library disk left its folders in Plex, and the erase of that disk then refused
 * ("Plex has a library folder on this disk"), with no way out in the app.
 *
 * The safe way, as `gonefolders.ts` does it, one library at a time: read the library again right before the change
 * (rule 3), send Plex every other folder unchanged, read it back (a change whose answer was lost may have happened,
 * rule 6), put back at once a folder Plex lost on the way, then ask Plex to scan that library. A library is never left
 * with no folder (Plex refuses one): its last folder is left, and said with the library's name. One run at a time
 * (rule 4), shared by both callers, and one writer of Plex's folder lists at a time with the other two (`folderwriter.ts`).
 *
 * A library whose only folder is on the disk has one way out here, and only when the caller asks for it (`swap`, the
 * owner's own tap): the library is given another folder first (`give`: the caller says which, or that there is none),
 * read back, and only once Plex shows the new folder does the old one go. So at every step the library has a folder.
 */
import type { PlexSection } from './plex.ts';
import { oneFolderWriter } from './folderwriter.ts';

export interface PlexFolderSide {
  sections(): Promise<PlexSection[]>;
  setFolders(section: PlexSection, locations: string[]): Promise<void>;
  refreshSection(key: string): Promise<void>;
}

/** Why a folder was left in Plex. `not_given`: Plex did not take the folder the library was to get in its place. */
export type LeftWhy = 'only_folder' | 'plex_no_answer' | 'plex_kept' | 'plex_dropped' | 'not_given';
export interface DropResult {
  /** none: Plex had no such folder; done: every one was taken out; partial: some were left (`left`); plex_no_answer: Plex was not read. */
  outcome: 'none' | 'done' | 'partial' | 'plex_no_answer';
  removed: string[];
  /** `library`, `give`: for a library's only folder — its name, and the folder it can be given in its place (null: none). */
  left: { folder: string; why: LeftWhy; library?: string; give?: string | null }[];
}
export interface DropOptions {
  /** For a library whose only folders are the ones to take out: the folder it can be given in their place (null: none). */
  give?: (section: PlexSection, all: PlexSection[]) => string | null;
  /** Do give it. Without this the folder is only named in the answer, and nothing of that library changes. */
  swap?: boolean;
  /** The disk rename's own call: the only one let through while a rename runs (`dropGate`). */
  owner?: 'rename';
}

/**
 * While a library disk's rename runs (set by the server: system/diskrename.ts), its folders in Plex are its own: every
 * other caller is refused (`busy`).
 */
export const dropGate: { renaming: () => boolean } = { renaming: () => false };

/** Every wait on Plex has its limit (rule 7). */
const within = <T>(p: Promise<T>, ms = 20_000): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)))]).finally(() => clearTimeout(timer));
};

/** A folder at `root` or inside it (never one that only begins with the same letters: "/Volumes/Disk 1" is not under "/Volumes/Disk"). */
export const underRoot = (folder: string, root: string): boolean => {
  const r = root.replace(/\/+$/, '');
  const f = folder.replace(/\/+$/, '');
  return !!r && (f === r || f.startsWith(`${r}/`));
};

let running = false;

/** Takes every folder `pick` names out of every Plex library. Throws `busy` while another run goes on. */
export async function dropFolders(plex: PlexFolderSide, pick: (folder: string) => boolean, opts: DropOptions = {}): Promise<DropResult> {
  if (running) throw new Error('busy');
  if (opts.owner !== 'rename' && dropGate.renaming()) throw new Error('busy');
  running = true;
  try {
    // One writer of Plex's folder lists at a time (`folderwriter.ts`): an add of a library disk's folder meanwhile
    // would otherwise be undone by the list sent here, or undo this change with the list it read before.
    return await oneFolderWriter(() => dropNow(plex, pick, opts));
  } finally {
    running = false;
  }
}

async function dropNow(plex: PlexFolderSide, pick: (folder: string) => boolean, opts: DropOptions): Promise<DropResult> {
  const first = await within(plex.sections()).catch(() => null);
  if (!first) return { outcome: 'plex_no_answer', removed: [], left: [] };
  const removed: string[] = [];
  const left: DropResult['left'] = [];
  for (const s of first.filter((x) => x.locations.some(pick))) {
    const all = await within(plex.sections()).catch(() => null);
    let before = all?.find((x) => x.key === s.key) ?? null;
    if (!all || !before) {
      left.push(...s.locations.filter(pick).map((folder) => ({ folder, why: 'plex_no_answer' as const })));
      continue;
    }
    const ours = before.locations.filter(pick);
    let rest = before.locations.filter((l) => !pick(l));
    if (!ours.length) continue;
    if (!rest.length) {
      // The library's only folder(s). Which folder it can be given instead is the caller's answer, on what Plex shows now.
      const give = opts.give?.(before, all) ?? null;
      const only = (why: LeftWhy) => left.push(...ours.map((folder) => ({ folder, why, library: before!.title, give })));
      if (!give || !opts.swap) {
        only('only_folder');
        continue;
      }
      // The new folder beside the old ones first, read back: the old ones go only from a library that shows the new one.
      const added = await within(plex.setFolders(before, [...before.locations, give]), 35_000).then(() => true, () => false);
      const mid = await within(plex.sections()).then((l) => l.find((x) => x.key === s.key) ?? null, () => null);
      if (!mid) {
        only('plex_no_answer');
        continue;
      }
      if (before.locations.some((l) => !mid.locations.includes(l))) {
        await within(plex.setFolders(before, before.locations), 35_000).catch(() => {});
        only('plex_dropped');
        continue;
      }
      if (!mid.locations.includes(give)) {
        only(added ? 'not_given' : 'plex_no_answer');
        continue;
      }
      before = mid;
      rest = mid.locations.filter((l) => !pick(l));
    }
    const from = before;
    const sent = await within(plex.setFolders(from, rest), 35_000).then(() => true, () => false);
    const after = await within(plex.sections()).then((l) => l.find((x) => x.key === s.key) ?? null, () => null);
    if (!after) {
      left.push(...ours.map((folder) => ({ folder, why: 'plex_no_answer' as const })));
      continue;
    }
    if (rest.some((l) => !after.locations.includes(l))) {
      await within(plex.setFolders(from, from.locations), 35_000).catch(() => {});
      left.push(...ours.map((folder) => ({ folder, why: 'plex_dropped' as const })));
      continue;
    }
    for (const folder of ours) {
      if (after.locations.includes(folder)) left.push({ folder, why: sent ? 'plex_kept' : 'plex_no_answer' });
      else removed.push(folder);
    }
    if (ours.some((f) => !after.locations.includes(f))) await within(plex.refreshSection(s.key)).catch(() => {});
  }
  return { outcome: !removed.length && !left.length ? 'none' : left.length ? 'partial' : 'done', removed, left };
}

/** For the log: counts and fixed words, never a folder or a disk name. */
export const dropSaid = (r: DropResult): string =>
  r.outcome === 'none' ? 'Plex had none of its folders'
  : r.outcome === 'plex_no_answer' ? 'Plex did not answer: its folders may still be in Plex'
  : `${r.removed.length} folder(s) taken out of Plex${r.left.length ? `, ${r.left.length} left (${[...new Set(r.left.map((l) => l.why))].join(', ')})` : ''}`;
