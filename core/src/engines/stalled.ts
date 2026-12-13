import { dropFrom, duty, fromSite, names, siteIndexer, sitesLabel } from '../sites/index.ts';
import type { StoredNames } from '../sites/site.ts';
import { blockedButImported, hasJoined, type EpisodeTitle } from './queuemsg.ts';
import fs from 'node:fs';
import { UPSCALE } from './profiles.ts';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { ArrClient } from './arr.ts';
import path from 'node:path';
import { diskOfContainerPath, diskThereOnMac, toHostPath } from '../notify/imports.ts';
import { SEEN_KEY, seenSinceStart, type SeenRecord } from '../stack/diskseen.ts';
import { NOT_NEEDED_GIVE_UP_MS, NOT_NEEDED_KEY, inDownloadsFolder, removalQuiet, seedStartHeld, shortHash } from './seedhold.ts';
import { mendOwns } from './mend.ts';
import { neverDownloaded } from './provision.ts';
import { fakeByFiles, fakeOf, noteFake } from './fakes.ts';
import { volumeMounted } from '../system/disks.ts';
import { handPickNoted } from './stuck.ts';
import { readLimit } from './stucklimit.ts';
import { isEngineCategory } from './categories.ts';
import { startedAll } from './qbittorrent.ts';
import { followedOnly } from './follow.ts';
import { movedLately } from '../system/movedlately.ts';

/**
 * Dead downloads hold queue slots forever (no metadata after hours, or no seeders for a day) while
 * healthy ones wait behind them. This removes them from qBittorrent, blocklists the release in
 * Sonarr/Radarr and lets them search for another release.
 */

interface Torrent {
  hash: string;
  name: string;
  content_path?: string;
  ratio?: number;
  seeding_time?: number;
  size?: number;
  total_size?: number;
  state: string;
  progress: number;
  time_active: number;
  last_activity: number;
  added_on: number;
  num_complete: number;
  num_seeds: number;
  save_path?: string;
  tracker?: string;
  category?: string;
}

const HOUR = 3600;

export function isDead(t: Torrent, now = Date.now() / 1000): boolean {
  // Metadata never arrived after 2 hours of trying: nobody has this torrent.
  if (t.state === 'metaDL') return t.time_active > 2 * HOUR;
  // No seeder in the whole swarm and nothing received for a day (after at least 12 h of trying).
  if (t.state === 'stalledDL') {
    const idleSince = t.last_activity > 0 ? t.last_activity : t.added_on;
    if (t.num_complete !== 0 || t.time_active <= 12 * HOUR) return false;
    // Almost done is worth waiting for a seeder a little longer — but not forever: after 3 days with
    // nothing received, look for another release too.
    return now - idleSince > (t.progress < 0.95 ? 24 : 72) * HOUR;
  }
  return false;
}

/**
 * A download the stuck limit keeps waiting its turn (stucklimit.ts, `held` with `at` since when) is judged as if it were
 * still trying: stalled, with the time it has waited added to its active time (the limit is our choice, not the
 * download's fault). Any other torrent is judged as it is.
 */
export function triedAsStalled<T extends Torrent>(t: T, held: { at: number } | undefined, now = Date.now() / 1000): T {
  if (!held || !/^(stopped|paused)DL$/.test(t.state)) return t;
  return { ...t, state: 'stalledDL', time_active: (t.time_active ?? 0) + Math.max(0, now - held.at / 1000) };
}

/**
 * Private tracker (a private site): dropping a torrent past the part its site counts (`dropFrom`) breaks the site's rules. Leave it. A private site's torrent
 * CineHarbor added itself has no indexer in the queue, so its own trackers are asked too. (Exported: Home says
 * "replaced by itself" only where this says no.)
 */
export const keptFromReplace = (indexer: string | undefined, ofSite: boolean | null, progress: number) => (siteIndexer(indexer ?? '') || ofSite !== false) && progress >= dropFrom(indexer);

/** `ofSite`: what the torrent's own trackers say (`fromSite`); null when that could not be told. */
async function replace(engine: ArrClient, t: Torrent, ofSite: boolean | null, handPicked: (recs: QueueRec[]) => boolean = () => false): Promise<'replaced' | 'kept' | null> {
  const q = await engine.get<{ records: QueueRec[] }>('/queue?pageSize=1000', 120_000).catch(() => null);
  const rec = q?.records.find((r) => r.downloadId?.toLowerCase() === t.hash.toLowerCase());
  if (!rec) return null;
  if (keptFromReplace(rec.indexer, ofSite, t.progress)) return 'kept';
  // A version the owner picked by hand is never replaced by itself (engines/stuck.ts notes the picks).
  if (handPicked(q!.records)) return 'kept';
  await engine.delete(`/queue/${rec.id}?removeFromClient=true&blocklist=true&skipRedownload=false`);
  return 'replaced';
}

const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|mov|wmv|webm)$/i;
const SAMPLE = /(^|[\/._ -])sample([\/._ -]|$)/i;

/**
 * A download stuck just short of done (no one shares its last pieces), whose videos are all complete:
 * the missing part is only extras (sample, nfo, pictures, subtitles). The indexes of those files —
 * skipping them lets the download finish and be imported. Null when a video itself is incomplete.
 */
export function onlyExtrasMissing(files: { name: string; index?: number; progress?: number; priority?: number }[]): number[] | null {
  const videos = files.filter((f) => VIDEO.test(f.name) && !SAMPLE.test(f.name));
  if (!videos.length || videos.some((f) => (f.progress ?? 0) < 1)) return null;
  const missing = files.filter((f, i) => (f.progress ?? 0) < 1 && (f.priority ?? 1) > 0 && !videos.includes(f) && (f.index ?? i) >= 0);
  return missing.length ? missing.map((f) => f.index ?? files.indexOf(f)) : null;
}

/** Characters exFAT (and Windows) can't store in a file or folder name. */
const BAD = /[:*?"<>|\\]/g;
export const safeName = (n: string) => n.replace(/\s*:\s*/g, ' - ').replace(BAD, '_');

/**
 * A torrent in qBittorrent's "error" state: most often a file name the disk can't store (exFAT has no
 * ':' '?' '*' …). Rename those files/folders inside the torrent to safe names and start it again.
 * Other errors: start it once more; if it is still failing next time, replace it with another release.
 */
/**
 * `held`: the start gate held the recheck or the start (the torrent's disk not there, its row not read: docs 6.25).
 * Nothing was done, and nothing is counted: the next round asks again (it is never taken for one that keeps failing).
 */
export async function fixErrored(stack: StackManager, t: Torrent, tried: Set<string>, log: (m: string) => void): Promise<'renamed' | 'restarted' | 'replace' | 'held'> {
  const q = stack.engines().qbit;
  const files = await q.files(t.hash).catch(() => [] as { name: string }[]);
  const bad = files.filter((f) => f.name.split('/').some((part) => BAD.test(part)));
  BAD.lastIndex = 0;
  if (bad.length) {
    // Folders first (longest path last), then files.
    const folders = new Set<string>();
    for (const f of bad) {
      const parts = f.name.split('/');
      for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
    }
    for (const dir of [...folders].sort((a, b) => a.split('/').length - b.split('/').length)) {
      const parts = dir.split('/');
      const fixed = [...parts.slice(0, -1).map(safeName), safeName(parts.at(-1)!)].join('/');
      const current = [...parts.slice(0, -1).map(safeName), parts.at(-1)!].join('/');
      if (current !== fixed) await q.renameFolder(t.hash, current, fixed).catch(() => {});
    }
    for (const f of bad) {
      const parts = f.name.split('/');
      const dir = parts.slice(0, -1).map(safeName).join('/');
      const oldPath = [dir, parts.at(-1)!].filter(Boolean).join('/');
      const newPath = [dir, safeName(parts.at(-1)!)].filter(Boolean).join('/');
      if (oldPath !== newPath) await q.renameFile(t.hash, oldPath, newPath).catch(() => {});
    }
    const checked = await q.recheck([t.hash]).catch(() => undefined);
    const started = startedAll(checked) ? await q.startTorrents([t.hash]).catch(() => undefined) : checked;
    if (!startedAll(started)) {
      log(`Download error: file names renamed, its check and start held for now (its disk); the next round asks again: ${t.name}`);
      return 'held';
    }
    log(`Download error fixed (file names the disk can't store were renamed): ${t.name}`);
    return 'renamed';
  }
  if (!tried.has(t.hash)) {
    const r = await q.startTorrents([t.hash]).catch(() => undefined);
    // Held at the gate: not a try (the next round starts it once its disk is there).
    if (!startedAll(r)) return 'held';
    tried.add(t.hash);
    return 'restarted';
  }
  return 'replace';
}

/**
 * qBittorrent writes unfinished files as "name.mkv.!qB" and renames them when done. When that rename
 * fails ("File exists"), qBittorrent believes the file is "name.mkv" while the whole movie is still in
 * "name.mkv.!qB" — Sonarr/Radarr then find nothing. Give those files their real names (on the Mac
 * side, never overwriting) so a recheck finds the data instead of downloading it all again.
 */
export async function adoptIncomplete(stack: StackManager, t: Torrent, root: string, dryRun = false): Promise<number> {
  // Its own disk first (docs 6.25): a disk that is gone is an empty folder on the Mac's own disk; nothing is renamed there.
  const disk = diskOfContainerPath(t.save_path);
  if (!disk || !diskThereOnMac(disk, root)) return 0;
  const q = stack.engines().qbit;
  const files = await q.files(t.hash).catch(() => [] as { name: string }[]);
  let fixed = 0;
  for (const f of files) {
    const host = toHostPath(path.posix.join(t.save_path ?? '', f.name), root);
    if (!fs.existsSync(host) && fs.existsSync(`${host}.!qB`)) {
      if (dryRun) {
        fixed++;
        continue;
      }
      try {
        fs.renameSync(`${host}.!qB`, host);
        fixed++;
      } catch {}
    }
  }
  return fixed;
}

/** Sonarr/Radarr already imported this download (so a torrent left behind with missing files is just a leftover). */
async function imported(engine: ArrClient, hash: string): Promise<boolean> {
  const h = await engine.get<{ records?: { eventType?: string; downloadId?: string }[] }>(`/history?downloadId=${hash.toUpperCase()}&pageSize=50`).catch(() => null);
  return !!h?.records?.some((r) => r.eventType === 'downloadFolderImported' && r.downloadId?.toLowerCase() === hash.toLowerCase());
}

type HistoryRec = { id: number; eventType?: string; downloadId?: string; date?: string; sourceTitle?: string; movieId?: number; episodeId?: number };

/** The id of a "grabbed" event that came after this download was already imported (a pointless re-download), or null. */
export function regrabbedAfterImport(records: HistoryRec[], hash: string): number | null {
  const mine = records.filter((r) => r.downloadId?.toLowerCase() === hash.toLowerCase() && r.date);
  const lastImport = Math.max(-Infinity, ...mine.filter((r) => r.eventType === 'downloadFolderImported').map((r) => Date.parse(r.date!)));
  if (lastImport === -Infinity) return null;
  const grab = mine.filter((r) => r.eventType === 'grabbed' && Date.parse(r.date!) > lastImport).sort((a, b) => Date.parse(b.date!) - Date.parse(a.date!))[0];
  if (!grab) return null;
  // Already marked failed (blocked) after that grab: nothing more to do.
  if (mine.some((r) => r.eventType === 'downloadFailed' && Date.parse(r.date!) >= Date.parse(grab.date!))) return null;
  return grab.id;
}

/**
 * The same release (same name, same movie/episode) imported twice or more in the last 2 days and grabbed
 * yet again: Sonarr/Radarr think it is an upgrade over the very file it produced (e.g. the release name
 * has a language or format tag the renamed file lost), so it would replace itself forever. Returns the
 * latest such grab to block, unless it was already marked failed.
 */
export function selfUpgradeLoops(records: HistoryRec[], now = Date.now()): HistoryRec[] {
  const recent = records.filter((r) => r.date && now - Date.parse(r.date) < 2 * 86_400_000 && r.sourceTitle);
  const key = (r: HistoryRec) => `${r.movieId ?? ''}|${r.episodeId ?? ''}|${r.sourceTitle!.toLowerCase()}`;
  const imports = new Map<string, number[]>();
  for (const r of recent.filter((x) => x.eventType === 'downloadFolderImported')) imports.set(key(r), [...(imports.get(key(r)) ?? []), Date.parse(r.date!)]);
  const out = new Map<string, HistoryRec>();
  for (const g of recent.filter((x) => x.eventType === 'grabbed').sort((a, b) => Date.parse(b.date!) - Date.parse(a.date!))) {
    const k = key(g);
    const times = imports.get(k) ?? [];
    // Imported at least twice before this grab (in the two days): a loop, whatever the order of the events.
    if (out.has(k) || times.filter((t) => t <= Date.parse(g.date!)).length < 2) continue;
    const failed = recent.some((r) => r.eventType === 'downloadFailed' && key(r) === k && Date.parse(r.date!) >= Date.parse(g.date!));
    if (!failed) out.set(k, g);
  }
  // A pack has one record per episode: one block per download is enough.
  return [...new Map([...out.values()].map((g) => [g.downloadId ?? g.id, g])).values()];
}

type QueueRec = { id: number; downloadId?: string; status?: string; indexer?: string; movieId?: number; episodeId?: number; seriesId?: number; trackedDownloadState?: string; statusMessages?: { messages?: string[] }[]; title?: string };

const msgOf = (r: QueueRec) => (r.statusMessages ?? []).flatMap((m) => m.messages ?? []).join(' | ');
/** Sonarr/Radarr show this as importBlocked or importPending (it keeps "retrying" forever). */
export const notAnUpgrade = (r: QueueRec) =>
  /^import(Blocked|Pending)$/.test(r.trackedDownloadState ?? '') && /Not an upgrade|Not a Custom Format upgrade|Not a quality revision upgrade/i.test(msgOf(r));

/**
 * The download's own path, as the engine names it when it finds nothing to import there, is a program qBittorrent is
 * told never to download (provision.ts): a fake whose one file was never downloaded. The engine never says "executable
 * file" about it (there is no file), only that the path does not exist, for ever (Nov 27).
 */
const PATH_IN_MSG = /(?:eligible for import in|not accessible by \w+:|does not exist[^:/]*:)\s*(\/.+?)\s*$/i;
const programOnly = (r: QueueRec) =>
  (r.statusMessages ?? []).flatMap((m) => m.messages ?? []).some((m) => {
    const p = PATH_IN_MSG.exec(m)?.[1];
    return !!p && neverDownloaded(p);
  });

/**
 * Downloads to throw away, with the release blocklisted:
 *  - fakes: a program instead of the video ("Found executable file with extension: '.exe'", or a path the
 *    engine cannot find that is a program, `programOnly`) — a new
 *    search starts right away;
 *  - finished downloads Sonarr/Radarr will not import because what you have is already as good
 *    ("Not an upgrade") — they only take space.
 * Never a private site's downloads (seeding counts there).
 */
/** The engine's words say a fake (a program, not the video), whatever site it came from: Home's verdict reads it too. */
export const fakeMessage = (r: QueueRec) => /Found executable file|executable file with extension/i.test(msgOf(r)) || programOnly(r);

export function junkDownloads(records: QueueRec[]): { rec: QueueRec; why: 'fake' | 'upscale' | 'not_upgrade' }[] {
  const out: { rec: QueueRec; why: 'fake' | 'upscale' | 'not_upgrade' }[] = [];
  const upscale = new RegExp(UPSCALE, 'i');
  const notUpgrade = notAnUpgrade;
  for (const r of records) {
    if (siteIndexer(r.indexer ?? '')) continue;
    const msg = msgOf(r);
    if (fakeMessage(r)) out.push({ rec: r, why: 'fake' });
    // An upscale that got through (e.g. grabbed before the rule knew its spelling): not wanted.
    else if (upscale.test(r.title ?? '')) out.push({ rec: r, why: 'upscale' });
    else if (notUpgrade(r)) {
      // A pack: only when no episode in it is still worth importing.
      const same = r.downloadId ? records.filter((x) => x.downloadId === r.downloadId) : [r];
      if (same.every(notUpgrade)) out.push({ rec: r, why: 'not_upgrade' });
    }
  }
  return out;
}

/** A finished download Sonarr/Radarr can't find on disk ("path does not exist", "no files eligible for import"). */
export const lostFiles = (r: { downloadId?: string; trackedDownloadState?: string }) =>
  !!r.downloadId && /importPending|importBlocked|failedPending/i.test(r.trackedDownloadState ?? '') && /does not exist|No files found are eligible/i.test(JSON.stringify(r));

/** Finished downloads Sonarr/Radarr can't find on disk ("path does not exist", "no files eligible for import"). */
async function lostAfterDownload(engine: ArrClient): Promise<string[]> {
  const q = await engine.get<{ records: { downloadId?: string; status?: string; trackedDownloadState?: string }[] }>('/queue?pageSize=1000', 120_000).catch(() => null);
  return (q?.records ?? [])
    .filter(lostFiles)
    .map((r) => r.downloadId!.toLowerCase());
}

/**
 * The movie records the cleaner imports itself (`importMatchedById`): blocked or pending, with a movie id and a download
 * id, and one of the two messages it tries. (Exported: Home says "CineHarbor will try" only of these.)
 */
export const importsItself = (x: QueueRec) => /^import(Blocked|Pending)$/.test(x.trackedDownloadState ?? '') && !!x.movieId && !!x.downloadId && /matched to movie by ID|Manual Import required/i.test(JSON.stringify(x.statusMessages ?? []));

/**
 * What came of the cleaner's own try to import a movie, since Core started (it tries each download once per run of
 * Core, so this lives exactly as long as its `tried`): `trying` (asked the engine, no answer yet), `gaveUp` (no video,
 * or rejections of another kind), `refused` (the engine refused the import), `accepted`. `at`: when, in ms.
 */
export type MovieImportTry = { at: number; outcome: 'trying' | 'gaveUp' | 'refused' | 'accepted' };
const movieTries = new Map<string, MovieImportTry>();
/** What the cleaner did with this download's movie, without asking anything (Home's list). Undefined: not tried in this run. */
export const movieImportTried = (downloadId: string): MovieImportTry | undefined => movieTries.get(downloadId.toLowerCase());

/**
 * Finished, but the release name differs from the movie's title ("Mirzapur The Film" for "Mirzapur: The
 * Movie"): Radarr knows which movie it is (it grabbed it for that movie) yet asks for a manual import.
 * Imports the main video file for that movie, once per download (`tried`).
 */
export async function importMatchedById(engine: ArrClient, records: QueueRec[], tried: Set<string>, log: (m: string) => void): Promise<number> {
  let n = 0;
  for (const r of records.filter(importsItself)) {
    if (tried.has(r.downloadId!)) continue;
    tried.add(r.downloadId!);
    // Only noted, never read here: what this does is decided by `tried`, as before.
    const note = (outcome: MovieImportTry['outcome']) => void movieTries.set(r.downloadId!.toLowerCase(), { at: Date.now(), outcome });
    note('trying');
    type MI = { path: string; size: number; quality?: unknown; languages?: unknown; releaseGroup?: string; rejections?: { reason?: string }[] };
    const items = await engine.get<MI[]>(`/manualimport?downloadId=${r.downloadId}&movieId=${r.movieId}&filterExistingFiles=false`, 120_000).catch(() => null);
    const video = (items ?? []).filter((i) => /\.(mkv|mp4|avi|m4v|ts)$/i.test(i.path) && !/sample/i.test(i.path)).sort((a, b) => b.size - a.size)[0];
    // Only rejections about the name/ID match (or none); anything else (not an upgrade, sample…) is left as it is.
    if (!video || (video.rejections ?? []).some((x) => !/matched|grab history|Unable to parse|Unknown Movie/i.test(x.reason ?? ''))) {
      note('gaveUp');
      log(`Movie needs a manual import, not done automatically (${video ? (video.rejections ?? []).map((x) => x.reason).join('; ') : 'no video file found'}): ${r.title}`);
      continue;
    }
    const ok = await engine
      .post('/command', { name: 'ManualImport', importMode: 'auto', files: [{ path: video.path, movieId: r.movieId, quality: video.quality, languages: video.languages, releaseGroup: video.releaseGroup, downloadId: r.downloadId }] })
      .then(() => true, () => false);
    note(ok ? 'accepted' : 'refused');
    log(ok ? `Movie imported although its name differs from the title (Radarr asked for a manual import): ${r.title}` : `Manual import of a movie failed: ${r.title}`);
    if (ok) n++;
  }
  return n;
}

/**
 * A finished download whose one video file has no extension (13 Dec 2026: a film's release named its file "… KLRK)"):
 * the engine refuses it for ever ("Invalid video file, unsupported extension: ''"). Its first bytes say what it is
 * (Matroska, or an MP4 box): it is given that extension inside the torrent (qBittorrent renames the file and goes on
 * seeding it, piece for piece the same), once per download per run of Core, and the engine's next look takes it.
 * Nothing is renamed on a guess: first bytes of no known video, a file that could not be read, more than one big file,
 * or a file under 200 MB.
 */
export type VideoExtDeps = {
  files: (hash: string) => Promise<{ name: string; size?: number }[]>;
  savePath: (hash: string) => Promise<string | null>;
  hostPath: (containerPath: string) => string | null;
  head: (hostPath: string) => Promise<Buffer | null>;
  rename: (hash: string, oldPath: string, newPath: string) => Promise<unknown>;
};
const NO_EXT = /unsupported extension:\s*''/i;
const HAS_EXT = /\.[a-z0-9]{2,4}$/i;
export async function addVideoExtension(d: VideoExtDeps, records: QueueRec[], tried: Set<string>, log: (m: string) => void): Promise<number> {
  let n = 0;
  for (const r of records) {
    if (!r.downloadId || !/^import(Blocked|Pending)$/.test(r.trackedDownloadState ?? '') || !NO_EXT.test(JSON.stringify(r.statusMessages ?? []))) continue;
    const hash = r.downloadId.toLowerCase();
    if (tried.has(hash)) continue;
    tried.add(hash);
    const files = await d.files(hash).catch(() => null);
    const big = (files ?? []).filter((f) => (f.size ?? 0) >= 200 * 1024 ** 2);
    if (big.length !== 1 || HAS_EXT.test(big[0].name.split('/').pop() ?? '')) continue;
    const save = await d.savePath(hash).catch(() => null);
    const host = save ? d.hostPath(`${save.replace(/\/+$/, '')}/${big[0].name}`) : null;
    const head = host ? await d.head(host).catch(() => null) : null;
    const ext = !head || head.length < 12 ? null : head.readUInt32BE(0) === 0x1a45dfa3 ? 'mkv' : head.subarray(4, 8).toString('latin1') === 'ftyp' ? 'mp4' : null;
    if (!ext) {
      log(`A finished download's video has no extension, and its first bytes did not say what it is (or could not be read): left as it is: ${r.title}`);
      continue;
    }
    const ok = await d.rename(hash, big[0].name, `${big[0].name}.${ext}`).then(() => true, () => false);
    log(ok ? `A finished download's video had no extension: named .${ext} (its first bytes say so), so the engine can take it: ${r.title}` : `A finished download's video has no extension; naming it .${ext} failed, tried again at the next run of Core: ${r.title}`);
    if (ok) n++;
    else tried.delete(hash);
  }
  return n;
}

/** Where the name fix (stage `qb-names`) saves a torrent it stopped, until its start was asked and did not fail. */
export const NAMES_STOPPED = 'stalled.namesStopped';
/** A torrent the name fix stopped: its hash, its name (for State now and the log), and when (ms). */
export type NameStop = { hash: string; name?: string; at: number };
type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
/** For callers that keep nothing (tests of other stages): what the name fix stopped is then known only to this run of Core. */
const memoryStore = (): Store => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.get(k) as T) ?? null, set: (k, v) => void m.set(k, v) };
};

/**
 * The stored removals of seeded private-site downloads nobody needs (`seed.notNeeded`), the shape the site's file always
 * gave them: why a saved removal was not made (fixed words; "not the site's" is the installed site's own word,
 * `names().notNeededWhy`), its end, and the removals saved before the engine is asked with the last 50 ends.
 */
type NotNeededWhy = 'notQueued' | 'refusal' | 'owes' | StoredNames['notNeededWhy'] | 'missing' | 'handPick' | 'outsideDownloads' | 'packJob';
type NotNeededDone = { at: number; kind: 'tv' | 'movie'; hash: string; outcome: 'removed' | 'kept' | 'gaveUp'; eps?: number; why?: NotNeededWhy };
type NotNeeded = { want?: Record<string, { at: number; kind: 'tv' | 'movie'; eps: number }>; done?: NotNeededDone[] };

export function startStalledCleaner(
  stack: StackManager,
  settings: SettingsStore,
  log: (m: string) => void,
  {
    intervalMs = 30 * 60_000,
    onReleased = (_hash: string) => {},
    paused = () => false,
    store = memoryStore(),
    plex,
  }: {
    intervalMs?: number;
    /** A private site's torrent no longer followed by Sonarr: the seeding guard removes it later. */ onReleased?: (hash: string) => void;
    /** Downloads paused by the user: nothing is started, rechecked or searched meanwhile. */ paused?: () => boolean;
    /** How Plex numbers a show (placebytitle.ts `PlexAsk`): a file of a placement sent again after a restart is planned with it, as at the owner's OK. */ plex?: import('./placebytitle.ts').PlexAsk;
    /** The stored state: the name fix saves there what it stopped, so a restart in between still starts it again. */ store?: Store;
  } = {},
) {
  const stopsSaved = () => store.get<NameStop[]>(NAMES_STOPPED) ?? [];
  // Read again at each change (rule 3): never written from a list read before an await.
  const forgetStop = (hash: string) => store.set(NAMES_STOPPED, stopsSaved().filter((r) => r.hash.toLowerCase() !== hash.toLowerCase()));
  const saveStop = (t: Torrent) => store.set(NAMES_STOPPED, [...stopsSaved().filter((r) => r.hash.toLowerCase() !== t.hash.toLowerCase()), { hash: t.hash, name: t.name, at: Date.now() }]);
  /**
   * What the name fix stopped and a restart, or a start that failed, left stopped: started again at the start of every
   * run, also while downloads are paused (a whole torrent downloads nothing; one the recheck found not whole is judged
   * by the pause's own round within a minute). A torrent no longer listed: forgotten. A list that cannot be read, or
   * answers empty (qBittorrent loading after its own restart), told nothing: the records wait for the next run.
   */
  /**
   * Why a start the name fix owes must wait, or null: the engines held (also while they are being stopped: the hold is
   * listed before the stop returns), the seeding guard's own "no starts now" (Stop everything, a switch, a disk taken
   * away), or the library disk not there (an unfinished torrent would download into the Mac's own disk). The record is
   * kept for the next run.
   */
  const startsHeld = (t?: { save_path?: string }): string | null => {
    if (stack.holds().length) return 'the engines are held';
    const guard = seedStartHeld(store);
    if (guard) return `no starts now (${guard})`;
    const root = settings.get().libraryRoot;
    if (!root || !fs.existsSync(root) || !volumeMounted(root)) return 'the library disk is not there';
    // The torrent's own disk (docs 6.25): Main there says nothing of another disk that dropped a moment ago.
    if (t) {
      const disk = diskOfContainerPath(t.save_path);
      if (!disk) return 'its disk is not known';
      if (!diskThereOnMac(disk, root)) return 'its disk is not there';
      if (!seenSinceStart(store.get<SeenRecord>(SEEN_KEY), disk)) return 'its disk is not seen from inside the download program';
    }
    return null;
  };
  const startWhatNamesStopped = async (q: ReturnType<StackManager['engines']>['qbit']) => {
    if (!stopsSaved().length) return;
    const wait = startsHeld();
    if (wait) {
      log(`Name fix: ${stopsSaved().length} torrent(s) it stopped wait to be started again: ${wait}`);
      return;
    }
    const list = (await q.torrents().catch(() => null)) as unknown as Torrent[] | null;
    if (!list?.length) {
      log(`Name fix: ${stopsSaved().length} torrent(s) it stopped are still to be started again; qBittorrent's list ${list ? 'answered empty' : 'did not answer'}, trying again at the next run`);
      return;
    }
    for (const r of stopsSaved()) {
      if (!list.some((x) => x.hash.toLowerCase() === r.hash.toLowerCase())) {
        forgetStop(r.hash);
        log(`Name fix: a torrent it had stopped is no longer in qBittorrent, nothing to start again: ${r.name ?? r.hash}`);
        continue;
      }
      // Asked again right before each start (rule 3): a hold may have begun during the read. One whose own disk is not
      // there waits (its record stays); the others go on.
      if (startsHeld()) return;
      const row = list.find((x) => x.hash.toLowerCase() === r.hash.toLowerCase());
      const own = startsHeld(row);
      if (own) {
        log(`Name fix: a torrent it stopped waits to be started again (${own}): ${r.name ?? r.hash}`);
        continue;
      }
      const ok = await q.startTorrents([r.hash]).then(startedAll, () => false);
      if (ok) forgetStop(r.hash);
      log(ok ? `Name fix: started again a torrent it had stopped and not started: ${r.name ?? r.hash}` : `Name fix: could not start again a torrent it had stopped (qBittorrent refused), trying again at the next run: ${r.name ?? r.hash}`);
    }
  };
  const tried = new Set<string>();
  const rechecked = new Set<string>();
  /** Downloads already handled once (per run of the app): a manual import tried, a skip reason logged. */
  const manualTried = new Set<string>();
  const extTried = new Set<string>();
  let stage = 'start';
  let running = false;
  /**
   * A fake (fakes.ts): its own file list, read right before acting (rule 3), must still say "no video, a program" —
   * not read: next round; a real video beside a stray program: no fake. A private site's one is never touched (rule 5): it is
   * recorded once and left for the owner. Else the intent is saved first (rule 1), then the engine removes it with its
   * own blocklist and deletes its files, and is asked to look for the episodes or film again. An engine that did not
   * answer the removal has done nothing we know of: no search, and the next round (the record still queued) tries again.
   */
  const removeFake = async (engine: ArrClient, kind: 'tv' | 'movie', records: QueueRec[], rec: QueueRec, t: Torrent | undefined, ofSite: boolean) => {
    const hash = (rec.downloadId ?? `queue-${rec.id}`).toLowerCase();
    if (t) {
      const files = await stack.engines().qbit.files(t.hash).catch(() => null);
      if (!files || !fakeByFiles(files)) return;
    }
    const title = rec.title ?? t?.name ?? hash;
    if (ofSite) {
      if (fakeOf(store, hash)?.phase !== names().fakePhase) {
        noteFake(store, { hash, title, kind, at: Date.now(), phase: names().fakePhase });
        log(`Fake release (a program, not a video) from ${sitesLabel()} — not deleted (seeding rules); left for you: ${title}`);
      }
      return;
    }
    noteFake(store, { hash, title, kind, at: fakeOf(store, hash)?.at ?? Date.now(), phase: 'removing' });
    const removed = await engine.delete(`/queue/${rec.id}?removeFromClient=true&blocklist=true&skipRedownload=true`).then(() => true, () => false);
    if (!removed) {
      log(`Fake release (a program, not a video): the engine did not answer the removal — tried again next round: ${title}`);
      return;
    }
    const eps = records.filter((x) => x.downloadId === rec.downloadId && x.episodeId).map((x) => x.episodeId!);
    const search = kind === 'tv' ? (eps.length ? { name: 'EpisodeSearch', episodeIds: eps } : null) : rec.movieId ? { name: 'MoviesSearch', movieIds: [rec.movieId] } : null;
    const searched = !!search && (await engine.post('/command', search).then(() => true, () => false));
    noteFake(store, { hash, title, kind, at: Date.now(), phase: 'removed', searched });
    log(`Fake release removed (a program, not a video) and blocked — ${searched ? 'searching again' : 'no search was taken; search on its page'}: ${title}`);
  };
  const readNotNeeded = () => store.get<NotNeeded>(NOT_NEEDED_KEY) ?? {};
  const endNotNeeded = (h: string, kind: 'tv' | 'movie', outcome: NotNeededDone['outcome'], extra: { eps?: number; why?: NotNeededWhy } = {}) => {
    const cur = readNotNeeded();
    const { [h]: _gone, ...want } = cur.want ?? {};
    store.set(NOT_NEEDED_KEY, { ...cur, want, done: [...(cur.done ?? []), { at: Date.now(), kind, hash: shortHash(h), outcome, ...extra }].slice(-50) });
  };
  /**
   * Saved removals of seeded private site downloads not needed, against a list that answered: gone from it, the removal was
   * made (or a restart cut its answer); saved over a day ago, given up (rule 7). An empty or failed list tells nothing.
   */
  const settleNotNeeded = (listed: Torrent[]) => {
    if (!listed.length) return;
    const inList = new Set(listed.map((t) => t.hash.toLowerCase()));
    for (const [h, x] of Object.entries(readNotNeeded().want ?? {})) {
      if (!inList.has(h)) {
        endNotNeeded(h, x.kind, 'removed', { eps: x.eps });
        log(`Seeded ${sitesLabel()} download that is not needed (${shortHash(h)}) is gone; its removal is counted as done`);
      } else if (Date.now() - x.at > NOT_NEEDED_GIVE_UP_MS) {
        endNotNeeded(h, x.kind, 'gaveUp', { eps: x.eps });
        log(`The removal of a seeded ${sitesLabel()} download that is not needed (${shortHash(h)}) was not done in a day; given up`);
      }
    }
  };
  /**
   * The engine's word on one download whose every record is an import refused as "not an upgrade" (`onlyNotNeeded`):
   * A private site's by its own trackers, every episode it covers (a pack: one record per episode) or the film has a file now, not
   * a hand pick, a title not moved lately. Any question not answered: null, "could not tell", which means "do not".
   */
  const notNeededCheck = async (engine: ArrClient, kind: 'tv' | 'movie', t: Torrent, recs: QueueRec[]): Promise<{ ok: true; eps: number } | { ok: false; why: NotNeededWhy } | { ok: null }> => {
    const e = stack.engines();
    const ofSite = await fromSite(e.qbit, t);
    if (ofSite === null) return { ok: null };
    if (!ofSite) return { ok: false, why: names().notNeededWhy };
    let eps = 1;
    if (kind === 'movie') {
      const id = recs[0].movieId;
      if (!id || recs.some((r) => r.movieId !== id)) return { ok: false, why: 'missing' };
      if (movedLately(store as never, 'movie', id)) return { ok: null };
      const film = await engine.get<{ hasFile?: boolean }>(`/movie/${id}`, 60_000).catch(() => null);
      if (!film || typeof film.hasFile !== 'boolean') return { ok: null };
      if (!film.hasFile) return { ok: false, why: 'missing' };
    } else {
      const seriesId = recs[0].seriesId;
      const ids = recs.map((r) => r.episodeId);
      if (!seriesId || recs.some((r) => r.seriesId !== seriesId) || ids.some((x) => x == null)) return { ok: false, why: 'missing' };
      if (movedLately(store as never, 'tv', seriesId)) return { ok: null };
      const all = await engine.get<{ id?: number; hasFile?: boolean }[]>(`/episode?seriesId=${seriesId}`, 120_000).catch(() => null);
      if (!Array.isArray(all) || !all.length) return { ok: null };
      const want = new Set(ids as number[]);
      eps = want.size;
      // An episode the answer does not name is not known to be there.
      for (const id of want) if (all.find((x) => x.id === id)?.hasFile !== true) return { ok: false, why: 'missing' };
    }
    if (handPickNoted(store, t, recs)) return { ok: false, why: 'handPick' };
    const hist = await engine.get<{ records?: { eventType?: string; data?: { releaseSource?: string } }[] }>(`/history?downloadId=${t.hash.toUpperCase()}&pageSize=50`, 60_000).catch(() => null);
    if (!Array.isArray(hist?.records)) return { ok: null };
    if (hist!.records!.some((r) => r.eventType === 'grabbed' && /interactive|push/i.test(r.data?.releaseSource ?? ''))) return { ok: false, why: 'handPick' };
    return { ok: true, eps };
  };
  /**
   * private site downloads that have seeded what the site is owed and that the engine will not import because the library's
   * file is as good or better are removed through the engine's queue with their files, not blocklisted (the owner,
   * Dec 3). Saved before the engine is asked (rule 1); a saved one is checked again in full at every run, and a definite
   * "no" ends it `kept`. Returns the downloads removed (the junk loop then leaves them alone).
   */
  const removeSeededNotNeeded = async (engine: ArrClient, kind: 'tv' | 'movie', records: QueueRec[], torrents: Torrent[], onItsDisk: (t: Torrent) => boolean): Promise<Set<string>> => {
    const removed = new Set<string>();
    // The site's rule (which refusals, and what "seeded its due" is); a build with no site that has one removes none.
    const nn = duty().notNeeded;
    if (!nn) return removed;
    const byId = new Map<string, QueueRec[]>();
    for (const r of records) if (r.downloadId) byId.set(r.downloadId.toLowerCase(), [...(byId.get(r.downloadId.toLowerCase()) ?? []), r]);
    const kept = (h: string, why: NotNeededWhy) => {
      const saved = readNotNeeded().want?.[h];
      if (saved && saved.kind === kind) endNotNeeded(h, kind, 'kept', { eps: saved.eps, why });
    };
    // A saved removal whose download this queue (which answered) no longer follows: not made (its torrent still listed;
    // one gone from the list was counted done before).
    for (const [h, x] of Object.entries(readNotNeeded().want ?? {})) if (x.kind === kind && !byId.has(h) && torrents.some((t) => t.hash.toLowerCase() === h)) kept(h, 'notQueued');
    for (const [h, recs] of byId) {
      if (!nn.refused(recs)) {
        kept(h, 'refusal');
        continue;
      }
      const t = torrents.find((x) => x.hash.toLowerCase() === h);
      // Not listed, or its disk away: nothing known this run.
      if (!t) continue;
      const mem = duty().memory(store);
      if (!nn.due(t as never, mem)) {
        kept(h, 'owes');
        continue;
      }
      if (!inDownloadsFolder(t)) {
        kept(h, 'outsideDownloads');
        continue;
      }
      if ((store.get<{ hash?: string }[]>('packs.partial') ?? []).some((j) => j.hash?.toLowerCase() === h)) {
        kept(h, 'packJob');
        continue;
      }
      if (removalQuiet(store, stack.holds(), paused())) return removed;
      const v = await notNeededCheck(engine, kind, t, recs);
      if (v.ok === null) continue;
      if (v.ok === false) {
        kept(h, v.why);
        continue;
      }
      // Rule 3: the questions took seconds. Asked again right before the removal, on a row read fresh.
      if (removalQuiet(store, stack.holds(), paused())) return removed;
      const fresh = (await stack.engines().qbit.torrents().catch(() => null)) as unknown as Torrent[] | null;
      const now2 = fresh?.find((x) => x.hash.toLowerCase() === h);
      if (!now2 || !onItsDisk(now2) || !nn.due(now2 as never, duty().memory(store)) || !inDownloadsFolder(now2)) continue;
      if (removalQuiet(store, stack.holds(), paused())) return removed;
      // Saved first (rule 1): a restart in between finds it and checks it all again.
      const cur = readNotNeeded();
      store.set(NOT_NEEDED_KEY, { ...cur, want: { ...(cur.want ?? {}), [h]: cur.want?.[h] ?? { at: Date.now(), kind, eps: v.eps } } });
      try {
        // No blocklist: the release is not bad, the library only has as good a file. Its files in the downloads folder go.
        await engine.delete(`/queue/${recs[0].id}?removeFromClient=true&blocklist=false&skipRedownload=true`);
      } catch (err) {
        log(`Seeded ${sitesLabel()} download that is not needed: the removal did not go through (${err instanceof Error ? err.message : String(err)}); checked again at the next run: ${t.name}`);
        continue;
      }
      endNotNeeded(h, kind, 'removed', { eps: v.eps });
      removed.add(h);
      log(`Seeded what ${sitesLabel()} asks (ratio ${Number(now2.ratio).toFixed(2)}, ${Math.round(Number(now2.seeding_time) / 3600)} h) and not an upgrade of the library's ${kind === 'movie' ? 'film' : `episode${v.eps > 1 ? 's' : ''}`} — removed with its files, not blocklisted: ${t.name}`);
    }
    return removed;
  };
  const run = async () => {
    stage = 'start';
    if (!settings.get().setupComplete || (await stack.status()).phase !== 'ready') return;
    const e = stack.engines();
    // Before the pause is asked: what this cleaner stopped itself, it starts again.
    stage = 'names-stopped';
    await startWhatNamesStopped(e.qbit);
    stage = 'start';
    // Paused: this cleaner restarts, rechecks and replaces downloads — all of which would start them.
    if (paused()) return;
    const listed = (await e.qbit.torrents().catch(() => [])) as unknown as Torrent[];
    const root = settings.get().libraryRoot;
    const diskOnline = !!root && fs.existsSync(root);
    // Each torrent by its own disk (docs 6.25): one whose disk dropped a moment ago reads `missingFiles` or `error` in the
    // minute before the watch stops everything, and must not be removed, replaced or renamed for it. A torrent on no
    // known disk is not touched either ("could not find out" means "do not").
    // A disk there on the Mac but not seen from inside the download program (a stale view: its torrents read missing
    // files) is taken as away: nothing of it is removed, replaced or started (stack/diskseen.ts).
    const seen = store.get<SeenRecord>(SEEN_KEY);
    const onItsDisk = (t: Torrent) => {
      const disk = diskOfContainerPath(t.save_path);
      return disk === 'main' ? diskOnline : !!disk && diskThereOnMac(disk, root) && seenSinceStart(seen, disk);
    };
    const torrents = listed.filter(onItsDisk);
    // First (cheap, and what matters most): fakes, upscales and finished non-upgrades in the queues.
    if (diskOnline) {
      stage = 'junk';
      settleNotNeeded(listed);
      for (const [engine, kind] of [[e.sonarr, 'tv'], [e.radarr, 'movie']] as const) {
        const q = await engine.get<{ records: QueueRec[] }>('/queue?pageSize=1000', 120_000).catch((err) => {
          log(`Cleanup check: ${kind === 'tv' ? 'Sonarr' : 'Radarr'} queue did not answer (${err instanceof Error ? err.message : err})`);
          return null;
        });
        // Seeded private site downloads that are not needed go first, with their files; the loop below leaves them alone.
        // Only on a queue that answered and a torrent list that did (an empty one tells nothing).
        // A show's download whose files are being put in their own episodes, or were in part (placebytitle.ts): none of
        // the passes that remove a finished download looks at it. Its messages can all read "not an upgrade" or
        // "already imported" while one episode is in no library file (Dec 9).
        const { placedSays } = await import('./placebytitle.ts');
        const placement = placedSays(store);
        const free = (recs: NonNullable<typeof q>['records']) => (kind === 'tv' ? recs.filter((r) => !r.downloadId || placement(r.downloadId) !== false) : recs);
        const notNeeded = q && listed.length ? await removeSeededNotNeeded(engine, kind, free(q.records), torrents, onItsDisk) : new Set<string>();
        const done = new Set<number>();
        for (const { rec, why } of junkDownloads(free(q?.records ?? []))) {
          if (done.has(rec.id) || notNeeded.has(rec.downloadId?.toLowerCase() ?? '')) continue;
          // One queue entry per episode of a pack: removing one removes the torrent for all.
          for (const other of q!.records.filter((x) => x.downloadId === rec.downloadId)) done.add(other.id);
          // A private site's torrent CineHarbor added itself (hand pick, planned takes, its own takes) has no
          // indexer in the queue: its own trackers tell. Deleting it before it has seeded is a hit and run,
          // so it is only let go of by Sonarr/Radarr and keeps seeding (the seeding guard removes it later).
          // Could not tell: leave it for the next round.
          const hash = rec.downloadId?.toLowerCase();
          const t = hash ? torrents.find((x) => x.hash.toLowerCase() === hash) : undefined;
          const ofSite = hash ? await fromSite(e.qbit, t ?? { hash }) : false;
          if (ofSite === null) continue;
          if (why === 'fake') {
            await removeFake(engine, kind, q!.records, rec, t, ofSite);
            continue;
          }
          if (ofSite) {
            for (const other of q!.records.filter((x) => x.downloadId === rec.downloadId)) await engine.delete(`/queue/${other.id}?removeFromClient=false&blocklist=false&skipRedownload=true`).catch(() => {});
            onReleased(hash!);
            log(`${sitesLabel()} download released from the queue instead of being thrown away — it keeps seeding on ${sitesLabel()}: ${rec.title}`);
            continue;
          }
          await engine.delete(`/queue/${rec.id}?removeFromClient=true&blocklist=true&skipRedownload=true`).catch(() => {});
          if (why === 'upscale') log(`Upscaled release removed and blocked (upscales are not allowed): ${rec.title}`);
          else log(`Finished download that is not better than what you have removed (with its files): ${rec.title}`);
        }
        // Finished, but the release name differs from the movie's title ("Mirzapur The Film" for "Mirzapur:
        // The Movie"): Radarr knows which movie it is (it grabbed it for that movie) yet asks for a manual
        // import. Import the main video file for that movie, once per download.
        if (kind === 'movie' && q) await importMatchedById(engine, q.records, manualTried, log);
        // A finished download whose one video has no extension: given the one its first bytes say (13 Dec 2026).
        if (q)
          await addVideoExtension(
            {
              files: (h) => e.qbit.files(h),
              // Only a torrent on a disk that is there (a folder in a gone disk's place is the Mac's own disk): else nothing is read.
              savePath: async (h) => {
                const t = listed.find((x) => x.hash.toLowerCase() === h);
                return t && onItsDisk(t) ? (t.save_path ?? null) : null;
              },
              hostPath: (p) => (root ? toHostPath(p, root) : null),
              head: async (p) => {
                const fh = await fs.promises.open(p, 'r');
                try {
                  const b = Buffer.alloc(12);
                  const { bytesRead } = await fh.read(b, 0, 12, 0);
                  return b.subarray(0, bytesRead);
                } finally {
                  await fh.close();
                }
              },
              rename: (h, a2, b2) => e.qbit.renameFile(h, a2, b2),
            },
            q.records,
            extTried,
            log,
          );
        // Finished, every episode already in the library, but Sonarr keeps it "blocked" forever because of
        // files it cannot place (specials named like a season). Release it from the queue: private site torrents
        // keep seeding (removed by the seeding guard once the site's rules are met), others go with their copy.
        if (kind === 'tv' && q) {
          type Ep = EpisodeTitle & { id: number; hasFile?: boolean; monitored?: boolean };
          const listOf = (seriesId: number) => engine.get<Ep[]>(`/episode?seriesId=${seriesId}`, 60_000).catch(() => null);
          // A file refused for the library's joined file (two parts kept as one) counts only when its name carries its
          // own episode's title: the show's titles are read first, once per show (not read: such a download waits).
          const titles = new Map<number, Ep[] | null>();
          for (const r of q.records) if (r.seriesId && !titles.has(r.seriesId) && hasJoined(r)) titles.set(r.seriesId, await listOf(r.seriesId));
          // A misnumbered pack put in its own episodes (placebytitle.ts): what came in is checked once a minute has
          // passed (also for one a restart cut short); seen there in full, it is let go like any pack the library holds.
          // A file that did not come in is sent again by itself from there (twice at most); a placement still open, or
          // ended short, keeps its download from being let go (`placedSays`). One that ended short is looked at again
          // here, and ends when every file is in, or its download has left the queue (`placedRound`).
          const { placedRound, placedSays } = await import('./placebytitle.ts');
          await placedRound(engine, store, q.records, Date.now(), { log, plex }).catch(() => {});
          for (const g of blockedButImported(q.records, (id) => (id ? titles.get(id) : null), placedSays(store))) {
            const eps = g.seriesId ? (titles.get(g.seriesId) ?? (await listOf(g.seriesId))) : null;
            const ids = new Set(g.recs.map((r) => r.episodeId).filter((x): x is number => x != null));
            // Every file of the download was either imported or is one Sonarr cannot place: it has nothing
            // more to give. Episodes it does not contain (a pack missing one, or numbered differently) are
            // searched for elsewhere instead of keeping the download blocked forever.
            if (!eps || !ids.size) continue;
            // An episode the owner stopped looking for (engines/follow.ts) is not searched for: a season the engine
            // numbers with one more episode than the pack has would otherwise be searched for at every round.
            const lacking = followedOnly([...ids].filter((id) => !eps.find((x) => x.id === id)?.hasFile), eps);
            const which = lacking.map((id) => eps.find((x) => x.id === id)).map((x) => `S${String(x?.seasonNumber ?? 0).padStart(2, '0')}E${String(x?.episodeNumber ?? 0).padStart(2, '0')}`);
            const t = torrents.find((x) => x.hash.toLowerCase() === g.downloadId);
            // A private site's single CineHarbor added itself has no indexer in the queue, and its tracker text is
            // empty while the tracker is away: its own trackers tell (could not tell: leave it this round).
            // Not in qBittorrent's list (or the list did not come): wait for it — a private site's one released now
            // would not be handed to the seeding guard.
            if (!t) continue;
            const ofSite = g.recs.some((r) => siteIndexer(r.indexer ?? '')) || (await fromSite(e.qbit, t));
            if (ofSite === null) continue;
            for (const r of g.recs) await engine.delete(`/queue/${r.id}?removeFromClient=${!ofSite}&blocklist=false&skipRedownload=true`).catch(() => {});
            if (ofSite) onReleased(g.downloadId);
            if (lacking.length) await engine.post('/command', { name: 'EpisodeSearch', episodeIds: lacking }).catch(() => {});
            log(`Download done (Sonarr kept it blocked over files it cannot place) — ${ofSite ? `released; it keeps seeding on ${sitesLabel()}` : 'removed with its extra copy'}${lacking.length ? `; not in it, searched elsewhere: ${which.join(', ')}` : ''}: ${t?.name ?? g.downloadId}`);
          }
        }
      }
    }
    stage = 'almost-done';
    // Stuck just short of done because only extras (sample, nfo…) are missing: skip those, so the
    // complete video is imported instead of waiting days for a seeder of a text file.
    for (const t of torrents.filter((x) => (x.state === 'stalledDL' || x.state === 'downloading') && x.progress >= 0.9 && x.progress < 1)) {
      const files = await e.qbit.files(t.hash).catch(() => null);
      const skip = files ? onlyExtrasMissing(files) : null;
      if (!skip) continue;
      await e.qbit.setFilePriority(t.hash, skip, 0).catch(() => {});
      log(`Almost-finished download: the video is complete, only extras were missing (${skip.length} file${skip.length > 1 ? 's' : ''}) — skipped them so it can be imported: ${t.name}`);
    }
    stage = 'leftovers';
    // Imported, but Sonarr/Radarr could not remove it from qBittorrent: a leftover with no files. Remove it (files untouched).
    for (const t of torrents.filter((x) => x.state === 'missingFiles')) {
      if (!diskOnline) break; // disk disconnected: every torrent looks "missing" — touch nothing
      // A private site's torrent shows no tracker text while its files are missing (a short USB drop): removing it
      // would end its seeding early. It is left for the restart below. Could not tell: leave it too.
      if ((await fromSite(e.qbit, t)) !== false) continue;
      if ((await imported(e.radarr, t.hash)) || (await imported(e.sonarr, t.hash))) {
        await e.qbit.deleteTorrents([t.hash], false).catch(() => {});
        t.state = 'removed';
        log(`Leftover download removed from qBittorrent (already in the library): ${t.name}`);
      }
    }
    // Imported (Sonarr/Radarr copied it into the library) but the torrent got stuck before it could be
    // removed — e.g. "checking resume data" forever. Its file in the downloads folder is a second copy:
    // remove the torrent and that copy. Never for the private site (seeding counts there).
    const active = new Set<string>();
    for (const c of [e.radarr, e.sonarr]) {
      const q = await c.get<{ records: { downloadId?: string; trackedDownloadState?: string }[] }>('/queue?pageSize=1000', 120_000).catch(() => null);
      if (!q) active.add('*'); // can't tell: touch nothing
      for (const r of q?.records ?? []) if (r.downloadId && r.trackedDownloadState !== 'imported') active.add(r.downloadId.toLowerCase());
    }
    for (const t of torrents.filter((x) => /^(checkingResumeData|stoppedDL|pausedDL|error)$/.test(x.state))) {
      if (!diskOnline || active.has('*')) break;
      if (active.has(t.hash.toLowerCase())) continue; // still a download in progress for Sonarr/Radarr (e.g. a pack)
      // Never a private site's: in error or right after a qBittorrent restart its tracker text is empty, so its own
      // trackers are asked (could not tell: leave it).
      if ((t.category ?? '').startsWith('cineharbor-') || (await fromSite(e.qbit, t)) !== false) continue;
      if ((await imported(e.radarr, t.hash)) || (await imported(e.sonarr, t.hash))) {
        await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
        t.state = 'removed';
        log(`Stuck download that is already in the library removed with its extra copy: ${t.name}`);
      }
    }
    stage = 'regrabs';
    // The same release grabbed again after it was already imported (e.g. a pack whose files say "REPACK"
    // while the pack is "REPACK2": Sonarr thinks the pack is an upgrade over its own files). Sonarr/Radarr
    // ignore a download they already imported, so it would download, never import, be cleaned up and be
    // grabbed again on the next search — forever. Stop it, delete its files and block that release.
    // Only unfinished downloads (a re-download in progress); one history query per such torrent.
    for (const t of torrents.filter((x) => x.state !== 'removed' && x.progress < 1 && isEngineCategory(x.category))) {
      if (!diskOnline || active.has('*')) break;
      if (active.has(t.hash.toLowerCase())) continue;
      // Never a private site's (deleting it unfinished is a hit and run). Its tracker text is empty while the tracker
      // is away, so its own trackers are asked; could not tell: leave it.
      if ((await fromSite(e.qbit, t)) !== false) continue;
      for (const c of [e.sonarr, e.radarr]) {
        const h = await c.get<{ records?: HistoryRec[] }>(`/history?downloadId=${t.hash.toUpperCase()}&pageSize=100`).catch(() => null);
        const grab = regrabbedAfterImport(h?.records ?? [], t.hash);
        if (!grab) continue;
        await c.post(`/history/failed/${grab}`, {}).catch(() => {});
        await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
        t.state = 'removed';
        log(`Release downloaded again although it is already in the library — stopped, deleted and blocked: ${t.name}`);
        break;
      }
    }
    stage = 'history';
    // The same check from Sonarr/Radarr's own history, for re-downloads already gone from qBittorrent
    // (finished and removed before the check above saw them): block the release so it isn't grabbed again.
    if (!active.has('*')) {
      for (const c of [e.sonarr, e.radarr]) {
        const recent = await c.get<{ records?: HistoryRec[] }>('/history?pageSize=1000&sortKey=date&sortDirection=descending', 120_000).catch(() => null);
        // Re-downloads already gone from qBittorrent, from this one page of history (no query per download:
        // many small queries lock the engines' database while they are busy).
        const recs = recent?.records ?? [];
        const ids = new Set(
          recs.filter((r) => r.eventType === 'grabbed' && r.downloadId && r.date && Date.now() - Date.parse(r.date) < 3 * 86_400_000).map((r) => r.downloadId!.toLowerCase()),
        );
        for (const id of ids) {
          if (active.has(id) || torrents.some((t) => t.hash.toLowerCase() === id && t.state !== 'removed')) continue;
          const grab = regrabbedAfterImport(recs, id);
          if (!grab) continue;
          await c.post(`/history/failed/${grab}`, {}).catch(() => {});
          const title = recs.find((r) => r.id === grab);
          log(`Release that was downloaded again although already in the library blocked, so it is not grabbed again: ${title?.sourceTitle ?? id}`);
        }
        for (const g of selfUpgradeLoops(recs)) {
          await c.post(`/history/failed/${g.id}`, {}).catch(() => {});
          const t = g.downloadId ? torrents.find((x) => x.hash.toLowerCase() === g.downloadId!.toLowerCase() && x.state !== 'removed') : undefined;
          // Blocking the release is enough to end the loop; the unfinished download is deleted only when
          // it is surely not a private site's (deleting a private site's one before it has seeded is a hit and run).
          if (t && t.progress < 1 && (await fromSite(e.qbit, t)) === false) {
            await e.qbit.deleteTorrents([t.hash], true).catch(() => {});
            t.state = 'removed';
          }
          log(`Same release kept replacing itself (downloaded and imported again and again) — blocked: ${g.sourceTitle}`);
        }
      }
    }
    // A pause (or Stop everything, or the library switch) that came while this run read the history: what
    // follows restarts, rechecks and replaces downloads, so it waits for the next run after the pause.
    if (paused()) return;
    stage = 'qb-names';
    // Files left with qBittorrent's ".!qB" suffix (its rename at completion failed): give them their real
    // names and recheck — the data is all there. Only torrents qBittorrent is not writing to right now.
    if (diskOnline) {
      const idle = /^(error|missingFiles|checkingResumeData|stoppedUP|stoppedDL|pausedUP|pausedDL|stalledUP)$/;
      for (const t of torrents.filter((x) => idle.test(x.state))) {
        if (paused()) return;
        if (!(await adoptIncomplete(stack, t, root!, true))) continue;
        // Its files were asked for (and the list read long before): judged again on a fresh row, with the pause asked
        // again, so the fix never begins on a torrent while paused.
        const fresh = ((await e.qbit.torrents().catch(() => null)) as unknown as Torrent[] | null)?.find((x) => x.hash === t.hash);
        if (paused()) return;
        if (!fresh || !idle.test(fresh.state)) continue;
        // Saved before the stop: a restart before the start below leaves the next run something to start again.
        saveStop(t);
        await e.qbit.stopTorrents([t.hash]).catch(() => {});
        const n = await adoptIncomplete(stack, t, root!);
        await e.qbit.recheck([t.hash]).catch(() => {});
        // Started again whatever the pause says: nobody else would start a whole torrent stopped here (the resume
        // starts only unfinished ones), and for the private site that owes its seeding that is a hit and run. One the recheck
        // finds not whole is judged by the pause's own round within a minute, by the pause's own rule.
        // Not while the engines are held, the guard says no starts, or the disk went away during the recheck: the stop
        // stays saved, and the run start after it starts the torrent (startWhatNamesStopped).
        const wait = startsHeld(t);
        const started = wait ? false : await e.qbit.startTorrents([t.hash]).then(startedAll, () => false);
        if (started) forgetStop(t.hash);
        rechecked.add(t.hash.toLowerCase());
        t.state = 'fixed';
        // A start held on purpose was never asked: said as held, not as qBittorrent refusing it.
        const after = started ? '' : wait ? `; left stopped for now (${wait}); the next run starts it` : '; qBittorrent refused to start it again, the next run tries again';
        log(`Unfinished-file name fixed (.!qB → real name, ${n} file(s)), rechecking${after}: ${t.name}`);
      }
    }
    stage = 'lost-files';
    // Finished, but Sonarr/Radarr can't find the file: have qBittorrent check what is really on disk.
    // If the file is missing it downloads it again; if it is there under the expected name, the import retries.
    if (diskOnline) {
      for (const hash of [...(await lostAfterDownload(e.radarr)), ...(await lostAfterDownload(e.sonarr))]) {
        const t = torrents.find((x) => x.hash.toLowerCase() === hash);
        if (!t || rechecked.has(hash)) continue;
        if (paused()) return;
        rechecked.add(hash);
        const checked = await e.qbit.recheck([t.hash]).catch(() => undefined);
        // Held at the gate (its disk not there): nothing asked; the engines still miss it at the next run, which asks again.
        if (!startedAll(checked)) {
          log(`Finished download not found on disk by Sonarr/Radarr — its check is held for now (its disk); the next run asks again: ${t.name}`);
          continue;
        }
        await e.qbit.startTorrents([t.hash]).catch(() => {});
        log(`Finished download not found on disk by Sonarr/Radarr — asked qBittorrent to check it again: ${t.name}`);
      }
    }
    for (const t of torrents.filter((x) => x.state === 'error' || x.state === 'missingFiles')) {
      if (!diskOnline) break;
      if (paused()) return;
      // A site or pack torrent the mending still tries (mend.ts: a check, then a start) is its own for now.
      if (mendOwns(store, t.hash)) continue;
      const r = await fixErrored(stack, t, tried, log).catch(() => null);
      if (r === 'replace') {
        const ofSite = await fromSite(e.qbit, t);
        const done = (await replace(e.sonarr, t, ofSite).catch(() => null)) ?? (await replace(e.radarr, t, ofSite).catch(() => null));
        if (done === 'replaced') log(`Download kept failing in qBittorrent — replaced with another release: ${t.name}`);
      }
    }
    // One the stuck limit keeps waiting its turn is judged as if it were trying (`triedAsStalled`).
    const turn = readLimit(store).held;
    for (const t of torrents.filter((x) => isDead(triedAsStalled(x, turn[x.hash.toLowerCase()])))) {
      if (paused()) return;
      const ofSite = await fromSite(e.qbit, t);
      const picked = (recs: QueueRec[]) => handPickNoted(store, t, recs);
      const done = (await replace(e.sonarr, t, ofSite, picked).catch(() => null)) ?? (await replace(e.radarr, t, ofSite, picked).catch(() => null));
      if (done === 'replaced') log(`Dead download replaced (searching for another release): ${t.name}`);
    }
  };
  // One run at a time (a slow run must not pile up with the next), and failures are logged, not swallowed.
  const guarded = async () => {
    if (running) return;
    running = true;
    const t0 = Date.now();
    try {
      await run();
      const s = Math.round((Date.now() - t0) / 1000);
      if (s > 120) log(`Cleanup check took ${s}s (slow engines)`);
    } catch (err) {
      log(`Cleanup check stopped at "${stage}": ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };
  const id = setInterval(() => void guarded(), intervalMs);
  const first = setTimeout(() => void guarded(), 5 * 60_000);
  return () => {
    clearInterval(id);
    clearTimeout(first);
  };
}
