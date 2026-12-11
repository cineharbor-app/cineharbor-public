import { packCount, type TorrentFile } from './placebytitle.ts';
import type { Episode } from './manualimport.ts';

/**
 * "This pack counts the season otherwise than the library" for a pack whose names carry no title (Dec 9). Home's card
 * and the hold of such a pack's import (engines/packhold.ts) both ask it; the answer is the reading the placement
 * itself uses (placebytitle.ts `packCount`: one video fewer than the season, one two-part story, the file at that
 * story's number about twice as long), so a card never promises what the sheet then cannot do.
 */

/** The seasons of `eps` that this torrent's files count with a two-part story as one file (certain, or not listed). */
export function countedSeasons(files: Pick<TorrentFile, 'name' | 'size' | 'path'>[], eps: Episode[]): number[] {
  const counted = packCount(files.map((f) => ({ ...f, hash: 'one' })), eps);
  const seasons = new Set<number>();
  for (const held of counted.values()) for (const e of held) seasons.add(e.seasonNumber);
  return [...seasons].sort((a, b) => a - b);
}

type QbitFiles = { files: (hash: string) => Promise<{ name: string; size?: number }[]> };
/** A torrent's file list does not change once it is known: kept for the run of Core. A failed read is asked again after a minute. */
const known = new Map<string, { at: number; files: Pick<TorrentFile, 'name' | 'size' | 'path'>[] | null }>();
const RETRY_MS = 60_000;
/** How long Home's answer waits for one torrent's file list. */
const ASK_MS = 4_000;

/** The files of a torrent as `packCount` reads them (null: the download program did not answer; rule 6: nothing told). */
export async function torrentFilesOnce(qbit: QbitFiles, hash: string, now = Date.now(), ms = ASK_MS): Promise<Pick<TorrentFile, 'name' | 'size' | 'path'>[] | null> {
  const key = hash.toLowerCase();
  const had = known.get(key);
  if (had && (had.files || now - had.at < RETRY_MS)) return had.files;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  // (A wait for this never keeps Core, or a test, from stopping.)
  timer!.unref?.();
  const list = await Promise.race([Promise.resolve().then(() => qbit.files(key)).catch(() => null), late]).finally(() => clearTimeout(timer));
  const files = Array.isArray(list) && list.length ? list.filter((f) => typeof f.size === 'number' && f.size > 0).map((f) => ({ name: f.name.split('/').pop() ?? f.name, size: f.size!, path: f.name })) : null;
  known.set(key, { at: now, files });
  if (known.size > 500) known.delete(known.keys().next().value!);
  return files;
}
/**
 * For a request that must answer at once (Home's list, rule 8): a list already read, or nothing now - and then it is
 * asked for in the background, once at a time per torrent, so the next look has it. After a read that did not answer,
 * nothing is asked from here for ten minutes (the download program is silent: asking at every look helps nobody).
 */
const asking = new Set<string>();
let silentUntil = 0;
const SILENT_MS = 10 * 60_000;
export function torrentFilesIfKnown(qbit: QbitFiles, hash: string, now = Date.now()): Pick<TorrentFile, 'name' | 'size' | 'path'>[] | null {
  const key = hash.toLowerCase();
  const had = known.get(key)?.files;
  if (had) return had;
  if (now < silentUntil || asking.has(key)) return null;
  asking.add(key);
  // Asked afresh, whatever the last answer (`now` past its retry time): the ten minutes above are this path's own limit.
  known.delete(key);
  torrentFilesOnce(qbit, key, now, 20_000)
    .then((files) => void (files ? 0 : (silentUntil = now + SILENT_MS)))
    .catch(() => void (silentUntil = now + SILENT_MS))
    .finally(() => asking.delete(key));
  return null;
}
/** For tests: forget what was read. */
export const forgetTorrentFiles = () => (known.clear(), asking.clear(), void (silentUntil = 0));
