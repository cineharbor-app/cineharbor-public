import { names, sitesLabel } from '../sites/index.ts';
import { neverDownloaded } from './provision.ts';

/**
 * Fake releases: a "video" that is a program (Nov 27: "… S01E05 1080p WEB H264-GRP.exe"). The cleaner (stalled.ts, its
 * junk stage) removes one from the engine's queue with the engine's blocklist (that release is never taken again),
 * deletes its files, and asks the engine to look for the episode or film again. Never a private site's one: it is only said on
 * Home ("a fake") and waits for the owner. Each one is recorded here, before it is acted on, for Home and State now.
 */

export const FAKES_KEY = 'fakes.removed';
/** Records kept this long (State now counts the last week). */
const KEEP_MS = 30 * 86_400_000;
const WEEK_MS = 7 * 86_400_000;

/**
 * `removing`: saved before the removal (a restart in between leaves it, and the next round acts again: the release is
 * still in the queue); `removed`: out of the queue, blocklisted, files deleted, the search asked (`searched` says if the
 * engine took it); `site`: a private site's one, left for the owner.
 */
export type FakeRecord = { hash: string; title: string; kind: 'tv' | 'movie'; at: number; phase: 'removing' | 'removed' | (string & {}); searched?: boolean };
type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };

const VIDEO = /\.(mkv|mp4|avi|m4v|ts|m2ts|wmv|mov|mpg|mpeg|webm|iso|vob)$/i;
/** A program's name: what qBittorrent is told never to download, and `.com` (left out of that list: site names end so). */
const program = (name: string) => neverDownloaded(name) || /\.com$/i.test(name);

/**
 * The torrent's own file list says it is a fake: not one video, and at least one program. A real video beside a stray
 * program is no fake (qBittorrent skips the program and the video is imported).
 */
export function fakeByFiles(files: { name: string }[]): boolean {
  return files.length > 0 && !files.some((f) => VIDEO.test(f.name)) && files.some((f) => program(f.name));
}

const saved = (s: Store) => s.get<FakeRecord[]>(FAKES_KEY) ?? [];

/** Saves (or updates) this download's record; older ones go. Re-read right before writing: only its own record changes. */
export function noteFake(s: Store, r: FakeRecord, now = Date.now()) {
  const rest = saved(s).filter((x) => x.hash !== r.hash && now - x.at < KEEP_MS);
  s.set(FAKES_KEY, [...rest, r]);
}

export function fakeOf(s: Store, hash: string): FakeRecord | null {
  return saved(s).find((x) => x.hash === hash.toLowerCase()) ?? null;
}

/** State now: the last week's fakes, and a removal a restart cut that no round finished. */
export function fakesStateLine(get: <T>(key: string) => T | null, now: number): { machine: string; state: string; since?: string; broken: string[] } {
  const week = (get<FakeRecord[]>(FAKES_KEY) ?? []).filter((r) => now - r.at < WEEK_MS);
  const n = (p: FakeRecord['phase']) => week.filter((r) => r.phase === p).length;
  const last = week.map((r) => r.at).sort((a, b) => b - a)[0];
  const stuck = week.filter((r) => r.phase === 'removing' && now - r.at > 3_600_000).length;
  return {
    machine: 'Fake releases',
    state: week.length ? `7 d: ${n('removed')} removed and looked for again (${week.filter((r) => r.phase === 'removed' && r.searched === false).length} with no search taken) · ${n(names().fakePhase)} from ${sitesLabel()} left for the owner` : 'none in 7 d',
    ...(last ? { since: new Date(last).toISOString() } : {}),
    broken: stuck ? [`${stuck} fake release(s) saved as being removed more than an hour ago, never finished`] : [],
  };
}
