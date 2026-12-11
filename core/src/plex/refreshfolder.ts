import type { PlexClient } from './plex.ts';

/** At most this many titles are read again for one folder (a show's season folder holds its episodes). */
const MAX_ITEMS = 40;

/**
 * Asks Plex to read again every film (or episode) whose file is right in `hostFolder` (the Mac's path). A scan of the
 * folder finds new files, but a title can keep offering a subtitle file that was deleted, and a player that had it
 * chosen fails to start ("Item not known when attempting to build decision"). Returns how many titles were asked.
 * A Plex that does not answer throws: the caller says it, and nothing else depends on it.
 */
export async function refreshItemsInFolder(plex: Pick<PlexClient, 'sections' | 'libraryFiles' | 'refreshItem'>, kind: 'movie' | 'tv', hostFolder: string, limitMs = 60_000): Promise<number> {
  const folder = hostFolder.replace(/\/+$/, '');
  const keys = new Set<string>();
  for (const s of await plex.sections()) {
    if (s.type !== (kind === 'movie' ? 'movie' : 'show')) continue;
    // Only a library that holds this folder is listed (a big one takes long to list).
    if (!s.locations.some((l) => folder === l.replace(/\/+$/, '') || folder.startsWith(`${l.replace(/\/+$/, '')}/`))) continue;
    for (const it of await plex.libraryFiles(s.key, kind === 'movie' ? 1 : 4, limitMs)) {
      if (!it.ratingKey) continue;
      const here = (it.Media ?? []).some((m) => (m.Part ?? []).some((p) => !!p.file && p.file.slice(0, p.file.lastIndexOf('/')) === folder));
      if (here) keys.add(it.ratingKey);
    }
  }
  const list = [...keys].slice(0, MAX_ITEMS);
  for (const k of list) await plex.refreshItem(k);
  return list.length;
}
