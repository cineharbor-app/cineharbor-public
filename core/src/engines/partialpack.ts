/**
 * One episode out of a season pack.
 *
 * A pack usually has far more seeders than a single old episode. So the viewer can take a pack and
 * download only the episode they want from it: Sonarr grabs the pack; once qBittorrent knows the
 * pack's files, every file but that episode's (video + its subtitles) is set to "do not download";
 * once Sonarr imported the episode, the pack is taken off Sonarr's queue (the torrent keeps seeding),
 * so the season's other episodes are free to be fetched again however suits them. An episode not in the
 * library after a week frees them the same way.
 * Jobs are kept in state, so they carry on across restarts.
 */
import type { StackManager } from '../stack/manager.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { neverDownloaded } from './provision.ts';

export interface PartialJob {
  title: string;
  seriesId: number;
  episodeId: number;
  season: number;
  episode: number;
  at: number;
  hash?: string;
  selected?: boolean;
  /** This episode is in the library. */
  imported?: boolean;
  /**
   * The episode's file before the pack (0: none; unknown: not imported yet). Read while the pack is not
   * complete: when the episode already had a file (an upgrade), only a different file means the pack's
   * one was imported.
   */
  fileId?: number;
  /** When Sonarr first failed to take the imported pack off its queue (the log says it once). */
  releaseFailedAt?: number;
  /**
   * The pack is being let go (written into every mate right before the first delete of its queue records):
   * no episode can be taken from it any more, and the next round finishes the letting-go, also after a restart.
   */
  releasing?: number;
  /**
   * Its episode was picked from another pack: the job that replaced it (`episodeId|title|at`). It stays and goes on
   * following its pack exactly as before, so the pack stays in Sonarr's queue and goes on downloading the episode,
   * but it is not the episode's job on the screens. Once a pack that replaced it is really there the round marks it
   * `releasing` (its pack is let go once its own torrent is found, its files chosen and the pack in Sonarr's queue, or
   * two minutes gone without it there), and makes it an ordinary job again only when
   * every job after it is gone without ever having found its torrent.
   */
  replacedBy?: string;
  /**
   * When the round found the job's torrent in qBittorrent (not set on a job that had its hash from the route). Sonarr
   * lists a grabbed torrent in its queue only seconds after qBittorrent has it: a marked job's pack with no record in
   * the queue yet is not taken for one Sonarr is done with until two minutes after this.
   */
  foundAt?: number;
  /**
   * No file of its pack could be chosen (the file names say no season and episode, "Show - 03.mkv"): the whole pack
   * downloads, as before packs were taken for one episode, and Sonarr imports it once it is done. So the pack is never
   * taken off Sonarr's queue for the one episode: not at the week's end, and not when the episode was picked from
   * another pack. Written into every job of the pack each time its files are chosen: true, or false when its files are
   * chosen. Not there: not known yet, on a job whose files were chosen by a version that did not store it (0.9.231,
   * and 0.9.232 unless the answer was "whole"); the round reads the pack's file list for it, and does not let the
   * pack go before it has the answer.
   */
  whole?: boolean;
}

const KEY = 'packs.partial';
const WEEK = 7 * 86_400_000;
const DAY = 86_400_000;
/** How long after its torrent was found a marked job waits for Sonarr to list the pack in its queue. */
const LISTED = 2 * 60_000;
const SUBS = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
// The episode files Sonarr imports (disc images and archives are not videos).
const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|mov|wmv|webm|mpg|mpeg|m2v|flv|divx|xvid|rmvb|rm|vob|ogm|ogv|3gp|asf|wtv|mk3d)$/i;
const SAMPLE = /(^|[\\/._ -])sample([\\/._ -]|$)/i;

export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A job's identity in the stored list (the same episode can have a job of another pack beside it). */
const jobId = (x: PartialJob) => `${x.episodeId}|${x.title}|${x.at}`;

/** The season and episodes a file name is about (S01E14, S01E14E15, 1x14). */
export function episodesIn(name: string): { season: number; episodes: number[] } | null {
  const base = name.split('/').pop() ?? name;
  const m = /S(\d{1,2})((?:[ ._-]?E\d{1,3})+)/i.exec(base);
  if (m) return { season: Number(m[1]), episodes: [...m[2].matchAll(/E(\d{1,3})/gi)].map((x) => Number(x[1])) };
  const x = /(?:^|[^0-9])(\d{1,2})x(\d{2,3})(?:[^0-9]|$)/i.exec(base);
  if (x) return { season: Number(x[1]), episodes: [Number(x[2])] };
  return null;
}

/** The files of a pack to download for one episode: its video and its subtitles. Null: not found. */
export function filesForEpisode(files: { name: string; index?: number }[], season: number, episode: number): number[] | null {
  const idx = (f: { index?: number }, i: number) => f.index ?? i;
  const mine = files
    .map((f, i) => ({ f, i: idx(f, i) }))
    .filter(({ f }) => {
      if (SAMPLE.test(f.name)) return false;
      if (!VIDEO.test(f.name) && !SUBS.test(f.name)) return false;
      const e = episodesIn(f.name);
      return !!e && e.season === season && e.episodes.includes(episode);
    });
  if (!mine.some(({ f }) => VIDEO.test(f.name))) return null;
  return mine.map(({ i }) => i);
}

/** The job without its note of what replaced it, or with another one. */
const noted = (j: PartialJob, by?: string): PartialJob => {
  const { replacedBy: _old, ...rest } = j;
  return by ? { ...rest, replacedBy: by } : rest;
};

/**
 * Adds the job of a tap. The episode's job before it (another pack, or the same one taken again) stays, with a note
 * of the new job (`replacedBy`): it is let go only once the new pack is really there (`settleReplaced`), and comes
 * back if Sonarr refuses the new pack (`undoPartialJob`). A job marked `releasing`, or replaced already, is left as
 * it is. All in one write: a round never sees the new job without the note, or the note without the job.
 */
export function addPartialJob(state: StateStore, job: PartialJob) {
  const jobs = state.get<PartialJob[]>(KEY) ?? [];
  // Another episode of a pack already taken: the same torrent, its files chosen again for both.
  const same = jobs.find((j) => norm(j.title) === norm(job.title) && j.hash);
  const next = same ? { ...job, hash: same.hash } : job;
  const by = jobId(next);
  const list = jobs.map((j) => {
    const x = j.episodeId === job.episodeId && !j.releasing && !j.replacedBy ? noted(j, by) : j;
    return same && x.hash === same.hash ? { ...x, selected: false } : x;
  });
  state.set(KEY, [...list, next]);
}

/**
 * Takes back a job whose pack Sonarr refused: it goes, and a job it had replaced points at whatever replaced this one
 * (another pack picked meanwhile), or is an ordinary job again. A job that has found its torrent in qBittorrent stays
 * whatever Sonarr said: the pack is really there, and it is followed (or let go) like any other.
 */
export function undoPartialJob(state: StateStore, job: PartialJob) {
  const jobs = state.get<PartialJob[]>(KEY) ?? [];
  const mine = jobs.find((j) => jobId(j) === jobId(job));
  if (!mine || mine.hash) return;
  state.set(KEY, jobs.filter((j) => j !== mine).map((j) => (j.replacedBy === jobId(mine) ? noted(j, mine.replacedBy) : j)));
}

/**
 * The round's decision on replaced jobs, from the list it is about to store and the jobs it dropped (`dropped`).
 * Applied until nothing changes:
 * - a job after it in the chain of notes has found its torrent (has a hash): that pack is really there. The replaced
 *   job is marked `releasing` when no other job shares its torrent (the next round lets the pack go, K5's way), or
 *   dropped when one does: that job carries the pack (a replaced one too: it still follows the pack), or when its pack
 *   downloads whole (`whole`: Sonarr keeps it and imports it). One whose own
 *   torrent is not found yet is marked all the same (sharing its pack by name): the round lets its pack go once the
 *   torrent is found (with its files chosen, and listed by Sonarr or two minutes gone), or gives it up after its 30
 *   minutes, as any job.
 * - every job after it is gone without a torrent: the note goes, and it is an ordinary job again.
 * - otherwise the note points at the first job of the chain still stored.
 */
function settleReplaced(list: PartialJob[], dropped: PartialJob[], at = Date.now()): PartialJob[] {
  let out = list;
  const gone = [...dropped];
  for (let changed = true; changed; ) {
    changed = false;
    for (const j of out) {
      if (!j.replacedBy) continue;
      let k: string | undefined = j.replacedBy;
      let live: string | undefined;
      let there = false;
      const seen = new Set<string>();
      while (k && !seen.has(k)) {
        seen.add(k);
        const key: string = k;
        const x: PartialJob | undefined = out.find((o) => jobId(o) === key) ?? gone.find((o) => jobId(o) === key);
        if (!x) break;
        if (out.includes(x)) live ??= key;
        if (x.hash) {
          there = true;
          break;
        }
        k = x.replacedBy;
      }
      if (there) {
        // Decided for good now, also for a job whose own torrent is not found yet: the job after it may leave the
        // list before that torrent comes (replaced and dropped in turn, or let go), and then nothing would be left
        // to say that a pack after it was there. Not found yet, it shares its pack with the jobs of the same name.
        const shared = out.some((o) => o !== j && (j.hash ? o.hash === j.hash : norm(o.title) === norm(j.title)));
        // A pack that downloads whole stays with Sonarr, which imports it once it is done: its job is dropped, never
        // marked (letting it go would leave the whole season downloading, followed by nobody).
        const drop = shared || (!!j.hash && out.some((o) => o.hash === j.hash && o.whole));
        if (drop) gone.push(j);
        out = drop ? out.filter((o) => o !== j) : out.map((o) => (o === j ? { ...noted(o), releasing: at } : o));
        changed = true;
        break;
      }
      if (live !== j.replacedBy) {
        out = out.map((o) => (o === j ? noted(o, live) : o));
        changed = true;
        break;
      }
    }
  }
  return out;
}

/**
 * A pack with episodes taken out of it (by title): already grabbed — no need to ask Sonarr again. Any stored job
 * of it counts, past its week, in the library, or replaced by a job of another pack: nothing was taken off Sonarr's queue yet, so Sonarr still tracks
 * the pack. (A fresh grab would not help anyway: the torrent is still in qBittorrent, and adding it again is
 * refused.) A job marked as being let go does not count.
 */
export const packTaken = (state: StateStore, title: string) => (state.get<PartialJob[]>(KEY) ?? []).some((j) => norm(j.title) === norm(title) && !j.releasing);

/** The pack is being let go (`releasing`): an episode taken from it now would follow a pack Sonarr no longer tracks. */
export const packLetGo = (state: StateStore, title: string) => (state.get<PartialJob[]>(KEY) ?? []).some((j) => norm(j.title) === norm(title) && !!j.releasing);

/**
 * Packs taken for some episodes only: torrent (hash, and release name until the hash is known) → the episodes
 * wanted from it. A pack being let go (`releasing`) is listed with none of its job's episodes: nothing of it is on
 * its way any more (the episode may come from another pack now), and leaving it out would show the whole season.
 * Of the jobs of one episode linked by notes (`replacedBy`), exactly one adds its episode: the last one whose torrent
 * is found, or the first one while none after it has its torrent. So a replaced job goes on counting until a pack
 * after it is really there, and the newer pack counts from then on: never both, never neither.
 */
export function partialSelection(state: StateStore): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  const jobs = (state.get<PartialJob[]>(KEY) ?? []).filter((j) => !j.releasing);
  // The jobs a job before them in a chain points at: not the first of their chain.
  const after = new Set(jobs.map((j) => j.replacedBy).filter((k): k is string => !!k));
  // A job after this one in its chain has found its torrent.
  const ahead = (j: PartialJob) => {
    const seen = new Set<string>();
    for (let k = j.replacedBy; k && !seen.has(k); ) {
      seen.add(k);
      const x = jobs.find((o) => jobId(o) === k);
      if (!x) return false;
      if (x.hash) return true;
      k = x.replacedBy;
    }
    return false;
  };
  const counts = (j: PartialJob) => !j.releasing && !ahead(j) && (!!j.hash || !after.has(jobId(j)));
  for (const j of state.get<PartialJob[]>(KEY) ?? []) {
    for (const k of [j.hash?.toLowerCase(), `title:${norm(j.title)}`]) if (k) out.set(k, new Set([...(out.get(k) ?? []), ...(counts(j) ? [j.episodeId] : [])]));
  }
  return out;
}

/** Is this queue entry (a pack's episode) one of the episodes really wanted from it? */
export function reallyWanted(sel: Map<string, Set<number>>, r: { downloadId?: string; title?: string; episodeId?: number }): boolean {
  const s = (r.downloadId ? sel.get(r.downloadId.toLowerCase()) : undefined) ?? (r.title ? sel.get(`title:${norm(r.title)}`) : undefined);
  return !s || (r.episodeId != null && s.has(r.episodeId));
}

type T = { hash: string; name: string; added_on: number; progress: number; state: string };
type F = { name: string; index?: number; priority?: number };

/**
 * Whether a pack downloads whole for these jobs, from its file list as qBittorrent gives it (with each file's priority):
 * an episode of a job could not be found among its files, and none of its videos (samples left out) is switched off.
 * One whose files were chosen for an episode before, and that is now asked for an episode it does not have, goes on
 * downloading what was chosen: called whole, it would stay in Sonarr's queue for good while only that one episode comes.
 * Only the videos are asked: qBittorrent itself switches off files on its list of names never to download (`*.lnk`,
 * `*.exe`, ..., provision.ts), which says nothing about what was chosen. A pack with no file CineHarbor counts as a
 * video (`.rar` parts, a kind of video it does not know) has every other file asked, as 0.9.232 asked it: nothing of
 * it could be chosen, so all of it downloads unless something switched a file off, and Sonarr imports what it can.
 * Left out of that question (since 0.9.234), as for a pack with videos: the files qBittorrent never downloads, and
 * samples (the release gate of 0.9.233 found such a pack answered "not whole" and let go at its week's end while its
 * parts went on downloading, followed by nobody).
 */
function packWhole(files: F[], mates: PartialJob[]) {
  const per = mates.map((x) => ({ x, files: filesForEpisode(files, x.season, x.episode) }));
  const missing = per.filter((p) => !p.files).map((p) => p.x);
  const videos = files.filter((f) => VIDEO.test(f.name) && !SAMPLE.test(f.name));
  // A pack of nothing else (a fake release of a program alone) is asked as before: every file.
  const rest = files.filter((f) => !neverDownloaded(f.name) && !SAMPLE.test(f.name));
  const asked = videos.length ? videos : rest.length ? rest : files;
  const allOn = asked.every((f) => f.priority !== 0);
  const why = videos.length
    ? allOn
      ? 'none of its videos is switched off, so the whole pack downloads'
      : 'a video of it is switched off: it goes on downloading only what was chosen before'
    : allOn
      ? asked.length < files.length
        ? 'the pack has no video file CineHarbor knows, and none of its files is switched off but those the download engine never downloads or samples, so the whole pack downloads'
        : 'the pack has no video file CineHarbor knows, and none of its files is switched off, so the whole pack downloads'
      : 'the pack has no video file CineHarbor knows, and a file of it is switched off; nothing was changed';
  return { per, missing, why, allOn, whole: missing.length > 0 && allOn };
}

const epLabel = (x: PartialJob) => `S${String(x.season).padStart(2, '0')}E${String(x.episode).padStart(2, '0')}`;

/**
 * Takes every record of a pack's torrent off Sonarr's queue. The torrent stays in qBittorrent with what it
 * has, and keeps seeding (`removeFromClient=false`). False: Sonarr did not hand over its queue, or refused a
 * delete — not done, a queue that was not read is not an empty one. 'kept': `mayGo`, asked once the queue is
 * read (an episode of the pack can be taken meanwhile), said no; nothing was taken off.
 * `mark` writes that the pack is being let go. The look, the mark and the first delete happen in one step, with
 * no wait between them: from then on the grab-pack route refuses the pack, so no episode can be taken from it
 * during the deletes, and nobody needs to look again.
 * 'early': no record of the pack in the queue while `early` says Sonarr may not have listed it yet; nothing was done.
 */
async function packOffQueue(e: ReturnType<StackManager['engines']>, hash: string, mayGo: () => boolean, mark: () => void, early = () => false): Promise<boolean | 'kept' | 'early'> {
  const q = await e.sonarr.get<{ records: { id: number; downloadId?: string }[] }>('/queue?pageSize=2000', 60_000).catch(() => null);
  if (!q) return false;
  if (!mayGo()) return 'kept';
  const records = (q.records ?? []).filter((x) => x.downloadId?.toLowerCase() === hash.toLowerCase());
  if (!records.length && early()) return 'early';
  mark();
  let off = true;
  for (const r of records) await e.sonarr.delete(`/queue/${r.id}?removeFromClient=false&blocklist=false&skipRedownload=true`).catch(() => void (off = false));
  return off;
}

export function startPartialPacks(stack: StackManager, state: StateStore, log: (m: string) => void, everyMs = 15_000) {
  let running = false;
  const tick = async () => {
    const jobs = state.get<PartialJob[]>(KEY) ?? [];
    if (!jobs.length || running) return;
    // A disk rename's torrent check has not passed: nothing is let go or deleted on qBittorrent's first states.
    if (state.get<{ torrentsChecked?: boolean }>('disks.rename')?.torrentsChecked === false) return;
    // Taken before the first wait: a slow status answer (Docker after the Mac wakes up) must not let the
    // next tick start a second round.
    running = true;
    try {
      if ((await stack.status()).phase !== 'ready') return;
      const e = stack.engines();
      const torrents = (await e.qbit.torrents()) as unknown as T[];
      const keep: PartialJob[] = [];
      const id = jobId;
      // A job of the same torrent that is not one of the mates this round started with: an episode taken from
      // the pack since (the route gives it the pack's hash). Sonarr must keep tracking the pack for it. Read
      // from the stored list once the queue is read.
      const others = (mates: PartialJob[], hash: string) => {
        const ids = new Set(mates.map(id));
        return (state.get<PartialJob[]>(KEY) ?? []).filter((x) => !ids.has(id(x)) && x.hash === hash);
      };
      // Written into the mates (in this round's list, and in the stored one right now) before the first delete.
      const markLetGo = (mates: PartialJob[]) => () => {
        const at = Date.now();
        for (const m of mates) m.releasing ??= at;
        const ids = new Set(mates.map(id));
        state.set(KEY, (state.get<PartialJob[]>(KEY) ?? []).map((x) => (ids.has(id(x)) ? { ...x, releasing: x.releasing ?? at } : x)));
      };
      // A job whose files were chosen and that has no answer yet whether its pack downloads whole (stored by 0.9.231),
      // while its torrent is in qBittorrent: the pack is not let go before the answer is read. A list that holds none of
      // the jobs' torrents (qBittorrent right after a restart can answer an empty one) tells nothing: as not read.
      const listed = (mates: PartialJob[]) => torrents.some((t) => t.hash === mates[0].hash) || !torrents.some((t) => jobs.some((x) => x.hash === t.hash));
      const unanswered = (mates: PartialJob[]) => mates.some((x) => x.selected && x.whole === undefined) && listed(mates);
      // Kept, and its file list read again every round, for a day past the week at most; then the jobs end and the pack
      // stays in Sonarr's queue ("could not find out" means "do not").
      const waitForAnswer = (mates: PartialJob[]) => {
        if (mates.every((x) => Date.now() - x.at > WEEK + DAY)) {
          // Which it was: the torrent is not in qBittorrent's list (a list with none of the jobs' torrents, as right after a
          // restart of qBittorrent, or the torrent gone), so its files were never asked for; or they were, with no answer.
          const why = torrents.some((t) => t.hash === mates[0].hash) ? 'its file list could not be read' : "the torrent is not in the download engine's list";
          log(`Season pack (${mates.map(epLabel).join(', ')} only): could not find out whether the whole pack downloads (${why}) — no longer followed; the pack stays in Sonarr's queue: ${mates[0].title}`);
          for (let k = keep.length - 1; k >= 0; k--) if (keep[k].hash === mates[0].hash) keep.splice(k, 1);
          return;
        }
        for (const m of mates) if (!keep.includes(m)) keep.push(m);
      };
      // A job whose pack's files were never chosen (no file list came, or qBittorrent refused the choice) ends at its week's
      // end as jobs ended before packs were let go: taken off Sonarr's queue, every file of the pack would download once
      // the files come, followed by nobody. The stalled cleaner deals with a dead download as with any other.
      const neverChosen = (x: PartialJob) => log(`Season pack (${epLabel(x)} only): not in the library after a week — no longer followed; its files were never chosen, so the pack stays in Sonarr's queue: ${x.title}`);
      // The end of a whole pack's jobs: "downloads" only of a torrent qBittorrent lists. One missing from a list that shows
      // other followed torrents is gone; a list that shows none of them (empty right after qBittorrent restarts) tells
      // nothing, so the torrent may be there and downloading (the same test as `listed`). Only the words differ: nothing
      // is sent to either engine.
      const wholeEnd = (hash: string, downloads: string) =>
        torrents.some((t) => t.hash === hash)
          ? downloads
          : !torrents.some((t) => jobs.some((x) => x.hash === t.hash))
            ? "its torrent could not be seen in the download engine's list right now, and nothing was taken off Sonarr's queue"
            : "its torrent is not in the download engine's list, and nothing was taken off Sonarr's queue";
      for (const j of jobs) {
        const label = `S${String(j.season).padStart(2, '0')}E${String(j.episode).padStart(2, '0')}`;
        // Found the pack in qBittorrent (its name is the release name).
        if (!j.hash) {
          const t = torrents.find((x) => norm(x.name) === norm(j.title) && x.added_on * 1000 >= j.at - 120_000);
          if (t) {
            j.hash = t.hash;
            j.foundAt = Date.now();
          } else if (Date.now() - j.at > 30 * 60_000) {
            log(`Season pack (${label} only): the pack never reached qBittorrent — given up: ${j.title}`);
            continue;
          }
        }
        // The episode's file before the pack's (0: none), so an upgrade is not taken for imported because the
        // old file is there. Read on its own step, never holding up the file choice: a Sonarr that does not
        // answer (busy, or the episode renumbered) must not let the whole season download, nor keep the job
        // past its week. One read a round serves both questions.
        if (!j.imported && (j.fileId === undefined || (j.hash && j.selected))) {
          const ep = await e.sonarr.get<{ hasFile?: boolean; episodeFileId?: number }>(`/episode/${j.episodeId}`).catch(() => null);
          if (ep && j.fileId === undefined) {
            const t = j.hash ? torrents.find((x) => x.hash === j.hash) : undefined;
            if (!ep.hasFile) j.fileId = 0;
            // A file seen only once the pack may be complete could already be the pack's own: still unknown, so
            // never "imported" (the week rule ends the job and takes the pack off Sonarr's queue).
            else if (!j.hash || (t && t.progress < 1)) j.fileId = ep.episodeFileId ?? 0;
          } else if (ep?.hasFile && j.fileId !== undefined && (!j.fileId || (ep.episodeFileId != null && ep.episodeFileId !== j.fileId))) j.imported = true;
        }
        if (j.hash && !j.selected) {
          const files = await e.qbit.files(j.hash).catch(() => []);
          if (files.length) {
            // Every episode wanted from this pack (several can be taken from one): their files, together.
            const mates = jobs.filter((x) => x.hash === j.hash);
            const { per, missing: lost, why, whole: found } = packWhole(files, mates);
            const missing = lost.map(epLabel);
            // A pack a job of which is stored whole has been downloading whole, in Sonarr's queue, maybe for days (0.9.232
            // could not tell `.mpg` files and the like apart): it stays whole, as that version kept it. Choosing its files
            // now would switch off the rest of a season on its way and let the pack go at the week's end.
            const stays = mates.some((x) => x.whole === true);
            const whole = stays || found;
            if (stays) log(`Season pack (${mates.map(epLabel).join(', ')} only): the whole pack has been downloading since an episode was taken from it before — it stays whole and in Sonarr's queue; nothing was changed: ${j.title}`);
            else if (missing.length) log(`Season pack: ${missing.join(', ')} not found in the pack — ${why}: ${j.title}`);
            else {
              const wanted = [...new Set(per.flatMap((p) => p.files!))];
              const skip = files.map((f, i) => f.index ?? i).filter((i) => !wanted.includes(i));
              // One torrent qBittorrent refuses must not cost the other jobs this round's progress: tried again next round.
              try {
                if (skip.length) await e.qbit.setFilePriority(j.hash, skip, 0);
                await e.qbit.setFilePriority(j.hash, wanted, 1);
              } catch (err) {
                if (Date.now() - j.at > WEEK) {
                  neverChosen(j);
                  continue;
                }
                log(`Season pack (${label} only): could not choose the pack's files (${err instanceof Error ? err.message : err}) — trying again: ${j.title}`);
                keep.push(j);
                continue;
              }
              const labels = mates.map((x) => `S${String(x.season).padStart(2, '0')}E${String(x.episode).padStart(2, '0')}`).join(', ');
              log(`Season pack (${labels} only): downloading just ${mates.length > 1 ? 'those episodes' : 'that episode'} (${wanted.length} of ${files.length} files): ${j.title}`);
            }
            for (const m of mates) {
              m.selected = true;
              m.whole = whole;
            }
          }
        } else if (j.hash && j.selected && j.whole === undefined && torrents.some((t) => t.hash === j.hash)) {
          // Files chosen by 0.9.231, which did not store whether the pack downloads whole: the answer is read from the
          // pack's file list, by the same rule. Only a read: nothing is sent to qBittorrent. Tried every round until read.
          const files = await e.qbit.files(j.hash).catch(() => []);
          if (files.length) {
            const mates = jobs.filter((x) => x.hash === j.hash);
            // None of its videos switched off: the whole pack downloads, also when this version finds the episode among
            // them (0.9.231 did not count `.mpg` and other kinds as videos, so it chose none of them).
            const { whole: found, allOn, why } = packWhole(files, mates);
            const whole = found || allOn;
            for (const m of mates) m.whole = whole;
            // The rule's own reason: a pack with no video is not "none of its videos is switched off".
            log(`Season pack (${mates.map(epLabel).join(', ')} only): ${whole ? `${why}: it stays in Sonarr's queue, which imports it when it is done` : why}: ${j.title}`);
          }
        }
        // All episodes taken from this pack are in the library: take the pack off Sonarr's queue (the
        // torrent stays and seeds), freeing the season's other episodes. A pack already marked as being let go
        // inside the week (a restart, or a delete that failed) is let go the same way, whatever Sonarr says of
        // the episode now: the route refuses it meanwhile.
        const marked = !!j.hash && jobs.some((x) => x.hash === j.hash && x.releasing);
        if (j.hash && (j.imported || marked)) {
          const mates = jobs.filter((x) => x.hash === j.hash);
          const all = mates.every((x) => x.imported);
          // The whole pack downloads (no file could be chosen): letting it go would leave the whole season downloading,
          // followed by nobody. The jobs end (their episodes are in the library, or were picked from another pack) and
          // the pack stays with Sonarr, which imports it once it is done. Nothing is sent to qBittorrent.
          if ((all || marked) && mates.some((x) => x.whole)) {
            const what = wholeEnd(j.hash, "the whole pack downloads (no file could be chosen) and stays in Sonarr's queue, which imports it when it is done");
            log(`Season pack (${mates.map(epLabel).join(', ')} only): ${all ? 'imported' : 'picked from another pack'} — no longer followed; ${what}: ${j.title}`);
            for (let k = keep.length - 1; k >= 0; k--) if (keep[k].hash === j.hash) keep.splice(k, 1);
            continue;
          }
          if (all || (marked && !mates.every((x) => Date.now() - x.at > WEEK))) {
            // From the mark, with episodes not in the library: the pack's files are chosen first (a magnet has none
            // until its metadata came), or the whole season would download, followed by nobody. A complete torrent
            // has nothing left to download. Until then the file choice above is tried every round.
            const t = torrents.find((x) => x.hash === j.hash);
            if (!all && !mates.every((x) => x.selected) && !(t && t.progress >= 1)) {
              keep.push(j);
              continue;
            }
            if (mates[mates.length - 1] === j) {
              if (!all && unanswered(mates)) {
                waitForAnswer(mates);
                continue;
              }
              const hash = j.hash;
              // A queue Sonarr did not hand over is not an empty one: the pack would stay in it for good, and
              // nobody looks again. So the job (and its mates) stays until the pack is really off the queue.
              // From the mark, a queue with no record of a torrent found minutes ago is not one Sonarr is done with
              // either: Sonarr lists a grabbed torrent only some seconds after qBittorrent has it.
              const early = () => !all && mates.some((x) => x.foundAt !== undefined && Date.now() - x.foundAt < LISTED);
              const off = await packOffQueue(e, hash, () => !others(mates, hash).length, markLetGo(mates), early);
              if (off === 'early') {
                for (const m of mates) if (!keep.includes(m)) keep.push(m);
                continue;
              }
              if (off === 'kept') {
                log(`Season pack (${mates.map(epLabel).join(', ')} only): imported — the pack stays in Sonarr's queue for an episode taken from it just now: ${j.title}`);
                for (let k = keep.length - 1; k >= 0; k--) if (keep[k].hash === hash) keep.splice(k, 1);
                continue;
              }
              // Not every mate is in the library when the pack is let go from its mark (its episode was picked
              // from another pack, or a restart came between the mark and the deletes).
              const why = mates.every((x) => x.imported) ? 'imported' : 'let go';
              if (!off) {
                const eps = mates.map((x) => `S${String(x.season).padStart(2, '0')}E${String(x.episode).padStart(2, '0')}`).join(', ');
                // A pack Sonarr never lets go of (a record it refuses for good) must not keep its jobs for
                // ever, asking every round: the week rule ends them as it ends any other job.
                if (mates.every((m) => Date.now() - m.at > 7 * 86_400_000)) {
                  log(`Season pack (${eps} only): ${why}, but Sonarr did not take the pack off its queue in a week — no longer followed: ${j.title}`);
                  for (let k = keep.length - 1; k >= 0; k--) if (keep[k].hash === j.hash) keep.splice(k, 1);
                  continue;
                }
                // Said once, then tried again quietly every round.
                if (!mates.some((m) => m.releaseFailedAt)) log(`Season pack (${eps} only): ${why}, but Sonarr did not take the pack off its queue — trying again every round: ${j.title}`);
                for (const m of mates) m.releaseFailedAt ??= Date.now();
                for (const m of mates) if (!keep.includes(m)) keep.push(m);
                continue;
              }
              log(`Season pack (${mates.map((x) => `S${String(x.season).padStart(2, '0')}E${String(x.episode).padStart(2, '0')}`).join(', ')} only): ${why} — the pack's other episodes are free again: ${j.title}`);
              // Its mates kept earlier in this round are done too.
              for (let k = keep.length - 1; k >= 0; k--) if (keep[k].hash === j.hash) keep.splice(k, 1);
            }
            continue;
          }
        }
        // A week without it: the pack is taken off Sonarr's queue, else the season's other episodes stay "in
        // queue" for good and are never searched again. The torrent stays in qBittorrent and keeps seeding.
        if (Date.now() - j.at > WEEK) {
          if (!j.hash) {
            log(`Season pack (${label} only): not in the library after a week — no longer followed: ${j.title}`);
            continue;
          }
          const hash = j.hash;
          const mates = jobs.filter((x) => x.hash === hash);
          // The whole pack downloads (no file could be chosen): it stays in Sonarr's queue, as before packs were taken
          // for one episode, so Sonarr imports the season once it is done.
          if (mates.some((x) => x.whole)) {
            const what = wholeEnd(hash, "the whole pack downloads and stays in Sonarr's queue, which imports it when it is done");
            log(`Season pack (${label} only): not in the library after a week — no longer followed; ${what}: ${j.title}`);
            continue;
          }
          // Another episode taken from the same pack, still inside its own week: Sonarr must keep tracking the
          // pack for that one. The pack is let go when the last of them ends.
          const waited = mates.filter((x) => Date.now() - x.at <= WEEK);
          if (waited.length) {
            log(`Season pack (${label} only): not in the library after a week — no longer followed; the pack stays in Sonarr's queue for ${waited.map(epLabel).join(', ')}: ${j.title}`);
            continue;
          }
          if (mates.some((x) => !x.selected)) {
            neverChosen(j);
            continue;
          }
          // Several ended together: the last of them lets go of the pack, for all.
          if (mates[mates.length - 1] !== j) continue;
          if (unanswered(mates)) {
            waitForAnswer(mates);
            continue;
          }
          const eps = mates.map(epLabel).join(', ');
          // Looked at again once the queue is read: another episode of this pack taken meanwhile needs the pack
          // in the queue.
          const off = await packOffQueue(e, hash, () => !others(mates, hash).length, markLetGo(mates));
          if (off === 'kept') {
            log(`Season pack (${eps} only): not in the library after a week — no longer followed; the pack stays in Sonarr's queue for an episode taken from it just now: ${j.title}`);
            continue;
          }
          if (off) {
            // "Keeps seeding" only of a torrent qBittorrent lists: one gone from it seeds nothing.
            const seeding = torrents.some((t) => t.hash === hash) ? 'the torrent keeps seeding' : "its torrent is not in the download engine's list";
            log(`Season pack (${eps} only): not in the library after a week — the pack was taken off Sonarr's queue and ${seeding}; the season's episodes can be searched again: ${j.title}`);
            continue;
          }
          // A failed answer is not "done": tried again every round for one more day, said once.
          const failedAt = mates.find((m) => m.releaseFailedAt)?.releaseFailedAt;
          if (failedAt && Date.now() - failedAt > DAY) {
            log(`Season pack (${eps} only): not in the library after a week, and Sonarr did not take the pack off its queue in a day — no longer followed; the pack is still in Sonarr's queue: ${j.title}`);
            continue;
          }
          if (!failedAt) log(`Season pack (${eps} only): not in the library after a week, but Sonarr did not take the pack off its queue — trying again every round for a day: ${j.title}`);
          for (const m of mates) m.releaseFailedAt ??= Date.now();
          for (const m of mates) if (!keep.includes(m)) keep.push(m);
          continue;
        }
        keep.push(j);
      }
      // The list as it is now decides: a job removed while this round ran (another pack refused by Sonarr) stays
      // gone. Jobs added meanwhile (another episode out of a pack) are kept, and their pack's files are chosen
      // again next round, with them. The note of what replaced a job is the stored one: the grab-pack route writes
      // and clears it while this round runs, and this round's copy was read before.
      const now = state.get<PartialJob[]>(KEY) ?? [];
      const still = new Map(now.map((x) => [id(x), x]));
      const seen = new Set(jobs.map(id));
      const kept = keep.filter((k) => still.has(id(k))).map((k) => noted(k, still.get(id(k))!.replacedBy));
      const added = now.filter((x) => !seen.has(id(x)));
      for (const a of added) {
        const same = kept.find((k) => (a.hash ? k.hash === a.hash : norm(k.title) === norm(a.title)));
        if (!same) continue;
        a.hash ??= same.hash;
        for (const k of kept) if (k.hash && k.hash === a.hash) k.selected = false;
      }
      // Replaced jobs are decided on the list as it is stored now, and on the jobs this round dropped (one given up
      // after its 30 minutes, with the note of what replaced it then).
      const ends = new Set([...kept, ...added].map(id));
      const dropped = jobs.filter((x) => !ends.has(id(x)) && still.has(id(x))).map((x) => noted(x, still.get(id(x))!.replacedBy));
      state.set(KEY, settleReplaced([...kept, ...added], dropped));
    } catch (err) {
      log(`Season pack (one episode): check failed (${err instanceof Error ? err.message : err})`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), everyMs);
  return () => clearInterval(timer);
}
