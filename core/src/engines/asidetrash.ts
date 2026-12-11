import path from 'node:path';
import { LOOK_MS } from './manualimport.ts';
import { matchByTitle } from './placebytitle.ts';
import { PENDING_MS, putSeasonRun, realDisk, seasonFlightBusy, seasonRuns, seasonSwap, showRunOpen, TRASH_KEEP_MS, type HeldFile, type SeasonConfirm, type SeasonDeps, type SeasonRun } from './placeseason.ts';
import type { EpisodeFile, LibEpisode } from './shiftedseasons.ts';

export { TRASH_KEEP_MS };

/**
 * "Delete" of a file set aside (Nov 29, the owner: three files of one season set aside in two holding folders, every
 * one of them another copy of an episode the library now has). One tap, no question (the owner dislikes them): the file
 * and its subtitles set aside with it move to a trash folder on the SAME disk (`<disk>/.cineharbor/trash/<run>/`, made
 * with `makeDirOnDisk`), "Deleted. Undo" is offered for some minutes, and the files are removed for good after 7 days by
 * the season tick. Undo moves them back into the set-aside folder.
 *
 * Safety: only a file of a run's own `set aside/` folder, checked on the disk right before the move (its real path under
 * that folder, no symbolic link, the disk there); never while a run of the show is open, nor while another tap of the
 * show is on its way (one at a time); the intent saved before the move (`trashing` / `untrashing`), and a move a
 * restart cut settled by what the disk holds at the next tick. Nothing outside the trash folder is ever removed.
 */

/** How long "Deleted. Undo" stays on the season. */
export const UNDO_SHOWN_MS = 10 * 60_000;

/** The run's trash folder: beside its holding folder, on the same disk. */
export const trashDirOf = (run: Pick<SeasonRun, 'hold'>) => path.join(path.dirname(path.dirname(run.hold)), 'trash', path.basename(run.hold));
const asideDirOf = (run: Pick<SeasonRun, 'hold'>) => path.join(run.hold, 'set aside');

export type AsideItem = {
  at: number;
  fileId: number;
  name: string;
  size: number;
  quality: string | null;
  /** The episode its library name says ("… - S01E06 - …"). */
  number: number | null;
  /**
   * That episode (and the one after it, where the season was shifted) has a file now; else the first that has none.
   * `told`: what this file holds was told by more than its library name (else it is no known copy of anything);
   * `unchecked`: set aside by "Use this one instead" on the owner's word - the file now in that episode was not checked.
   */
  hint: { has: boolean; number: number; told: boolean; unchecked?: true } | null;
  state: 'aside' | 'returning' | 'trashing' | 'trashed' | 'swapping';
  /**
   * "Use this one instead": its name says one episode for sure, which has a file of another quality now. `unsure`: nothing
   * but its library name says so (the screen says to use it only if the owner knows; the tap says so to Core).
   */
  swap?: { number: number; quality: string | null; unsure: boolean };
  /** Deleted: until when the trash keeps it. */
  until?: number;
};

/**
 * "Use this one instead" is offered for a file set aside whose name says one episode of the season for sure (the same
 * title rules), when that episode has a file of ANOTHER quality now (a better or other copy; the same quality gains
 * nothing). Checked again, with Plex and the download's files, when tapped (`seasonSwap`).
 */
export function swapOffer(read: { eps: LibEpisode[]; files: LibFile[] } | null, season: number, name: string): { number: number; quality: string | null } | null {
  if (!read) return null;
  const m = matchByTitle(name, read.eps);
  if (!m.sure || m.episodes.length !== 1) return null;
  const e = m.episodes[0] as LibEpisode;
  if (e.seasonNumber !== season || !e.episodeFileId) return null;
  const there = read.files.find((f) => f.id === e.episodeFileId);
  const q = qualityOf(name);
  const thereQ = (there?.quality as { quality?: { name?: string } } | null | undefined)?.quality?.name ?? (there ? qualityOf((there.path ?? there.relativePath ?? '').split('/').pop() ?? '') : null);
  if (!there || !q || (thereQ && thereQ === q)) return null;
  return { number: e.episodeNumber, quality: q };
}
export const qualityOf = (name: string) => /\[([^\]]+)\]\.[a-z0-9]{2,4}$/i.exec(name)?.[1] ?? null;
const numberOf = (name: string) => {
  const m = /(?:^|[^a-z0-9])s\d{1,2}e(\d{1,3})/i.exec(name);
  return m ? Number(m[1]) : null;
};

/**
 * Every file of a season set aside by any run and still kept (in its holding folder, or deleted a moment ago: Undo).
 * `eps`: the shows engine's episodes (null: not answered, no hint).
 */
type LibFile = EpisodeFile & { quality?: unknown };
export function asideList(store: SeasonDeps['store'], read: { eps: LibEpisode[]; files: LibFile[] } | null, seriesId: number, season: number, now: number): AsideItem[] {
  const out: AsideItem[] = [];
  const eps = read?.eps ?? null;
  const hasFile = (n: number) => eps?.find((e) => e.seasonNumber === season && e.episodeNumber === n)?.episodeFileId;
  const exists = (n: number) => !!eps?.some((e) => e.seasonNumber === season && e.episodeNumber === n);
  for (const r of seasonRuns(store).filter((x) => x.seriesId === seriesId && x.season === season).sort((a, b) => a.at - b.at)) {
    for (const f of r.files.filter((x) => x.aside)) {
      const shown = f.end === 'aside' || (f.end === 'trashed' && f.trash && now - f.trash.at < UNDO_SHOWN_MS);
      if (!shown && !f.trashing && !f.untrashing && !f.swapping) continue;
      const number = numberOf(f.name);
      let hint: AsideItem['hint'] = null;
      if (eps && number != null) {
        // The episode its name says, and the next one (a shifted season's file holds the next story).
        const want = [number, ...(exists(number + 1) ? [number + 1] : [])];
        const none = want.find((n) => !hasFile(n));
        const told = !!f.holds?.length;
        const unchecked = f.unchecked != null ? { unchecked: true as const } : {};
        hint = none == null ? { has: true, number: f.unchecked ?? number, told, ...unchecked } : { has: false, number: none, told, ...unchecked };
      }
      const state = f.swapping ? 'swapping' : f.trashing ? 'trashing' : f.untrashing ? 'trashed' : f.returning ? 'returning' : f.end === 'trashed' ? 'trashed' : 'aside';
      const offer = state === 'aside' ? swapOffer(read, season, f.name) : null;
      const target = offer ? read?.eps.find((e) => e.seasonNumber === season && e.episodeNumber === offer.number) : null;
      const swap = offer ? { ...offer, unsure: !(target && f.holds?.includes(target.id)) } : null;
      out.push({ at: r.at, fileId: f.fileId, name: f.name, size: f.size, quality: qualityOf(f.name), number, hint, state, ...(swap ? { swap } : {}), ...(f.trash ? { until: f.trash.at + TRASH_KEEP_MS } : {}) });
    }
  }
  return out;
}

export type TrashAnswer = { ok: true; until?: number } | { ok: false; why: 'gone' | 'busy' | 'disk_away' | 'disk_unread' | 'not_aside' | 'move_failed' | string };

/** One tap per show at a time (two taps, two devices). */
const tapping = new Set<number>();
async function oneAtATime<T>(deps: SeasonDeps, seriesId: number, fn: () => Promise<T>): Promise<T | { ok: false; why: 'busy' }> {
  if (tapping.has(seriesId) || seasonFlightBusy(seriesId)) return { ok: false, why: 'busy' };
  tapping.add(seriesId);
  try {
    if (showRunOpen(deps.store, seriesId)) return { ok: false, why: 'busy' };
    return await fn();
  } finally {
    tapping.delete(seriesId);
  }
}
const find = (deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number) => {
  const run = seasonRuns(deps.store).find((r) => r.seriesId === seriesId && r.season === season && r.at === at);
  return { run, f: run?.files.find((x) => x.fileId === fileId && x.aside) };
};
/** One file's fields written: the record read again right before (rule 3: another device may have changed the run). */
function write(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number, change: (f: HeldFile) => void) {
  const { run, f } = find(deps, seriesId, season, at, fileId);
  if (!run || !f) return;
  change(f);
  putSeasonRun(deps.store, run, (deps.now ?? Date.now)());
}

/**
 * Checked on the disk right before anything moves: the file is in the run's own `set aside/` folder, by its real path
 * (no link anywhere on the way), and is no link itself. Not readable: not moved.
 */
async function insideAside(deps: SeasonDeps, run: SeasonRun, p: string): Promise<'ok' | 'outside' | 'unread'> {
  const disk = deps.disk ?? realDisk;
  if (!disk.real) return 'unread';
  const dir = asideDirOf(run);
  if (path.dirname(p) !== dir) return 'outside';
  try {
    const [d, f] = [await disk.real(dir), await disk.real(p)];
    if (!d || !f || f.link || d.link) return f === null ? 'outside' : 'outside';
    return f.path === path.join(d.path, path.basename(p)) ? 'ok' : 'outside';
  } catch {
    return 'unread';
  }
}

/** "Delete": the file set aside and its subtitles to the trash on the same disk. */
export function asideDelete(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number): Promise<TrashAnswer> {
  return oneAtATime(deps, seriesId, async () => {
    const disk = deps.disk ?? realDisk;
    const now = deps.now ?? Date.now;
    const { run, f } = find(deps, seriesId, season, at, fileId);
    if (!run || !f || f.end !== 'aside' || f.returning || f.trashing || f.untrashing) return { ok: false, why: 'gone' };
    if (!disk.mounted(run.hold)) return { ok: false, why: 'disk_away' };
    const subs = f.subs.filter((s) => path.dirname(s.held) === asideDirOf(run));
    for (const p of [f.held, ...subs.map((s) => s.held)]) {
      const where = await insideAside(deps, run, p);
      if (where === 'unread') return { ok: false, why: 'disk_unread' };
      if (where === 'outside') {
        deps.log(`Delete a file set aside: ${p} is not a plain file of the run's own set-aside folder; nothing moved`);
        return { ok: false, why: 'not_aside' };
      }
    }
    const dir = trashDirOf(run);
    // The intent first (rule 1): a restart in the middle is settled by the disk (`asideTrashTick`).
    const trash = { dir, file: path.join(dir, path.basename(f.held)), subs: subs.map((s) => ({ from: s.held, to: path.join(dir, path.basename(s.held)) })), at: now() };
    write(deps, seriesId, season, at, fileId, (x) => Object.assign(x, { trashing: now(), trash }));
    try {
      if (!disk.mounted(run.hold)) throw new Error('disk_missing');
      await disk.makeDir(dir);
      await disk.rename(f.held, trash.file);
      for (const s of trash.subs) if (await disk.stat(s.from)) await disk.rename(s.from, s.to);
    } catch (err) {
      deps.log(`Delete a file set aside: the move stopped (${err instanceof Error ? err.message : String(err)}); the disk tells at the next tick (${f.name})`);
      return { ok: false, why: 'move_failed' };
    }
    const at2 = now();
    write(deps, seriesId, season, at, fileId, (x) => {
      delete x.trashing;
      x.end = 'trashed';
      x.trash = { ...trash, at: at2 };
    });
    f.trash = { ...trash, at: at2 };
    deps.log(`Delete a file set aside: ${f.name} moved to the trash on the same disk (${dir}); removed for good after 7 days`);
    return { ok: true, until: f.trash.at + TRASH_KEEP_MS };
  });
}

/**
 * "Use this one instead" (placeseason.ts `seasonSwap`), behind the same one-tap-per-show guard as Delete and Undo.
 * `unsure`: the owner said he knows it is that episode (nothing else tells it).
 */
export function asideSwap(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number, unsure = false): Promise<SeasonConfirm> {
  return oneAtATime(deps, seriesId, () => seasonSwap(deps, seriesId, season, at, fileId, { unsure }));
}

/** "Undo": the file and its subtitles back from the trash into the set-aside folder. */
export function asideUndo(deps: SeasonDeps, seriesId: number, season: number, at: number, fileId: number): Promise<TrashAnswer> {
  return oneAtATime(deps, seriesId, async () => {
    const disk = deps.disk ?? realDisk;
    const now = deps.now ?? Date.now;
    const { run, f } = find(deps, seriesId, season, at, fileId);
    if (!run || !f || f.end !== 'trashed' || !f.trash || f.trashing || f.untrashing) return { ok: false, why: 'gone' };
    if (!disk.mounted(run.hold)) return { ok: false, why: 'disk_away' };
    const trash = f.trash;
    write(deps, seriesId, season, at, fileId, (x) => (x.untrashing = now()));
    try {
      await disk.makeDir(asideDirOf(run));
      await disk.rename(trash.file, f.held);
      for (const s of trash.subs) if (await disk.stat(s.to)) await disk.rename(s.to, s.from);
    } catch (err) {
      deps.log(`Undo a delete: the move stopped (${err instanceof Error ? err.message : String(err)}); the disk tells at the next tick (${f.name})`);
      return { ok: false, why: 'move_failed' };
    }
    const dir = trash.dir;
    write(deps, seriesId, season, at, fileId, (x) => {
      delete x.untrashing;
      delete x.trash;
      x.end = 'aside';
    });
    await disk.removeEmptyDir(dir).catch(() => {});
    deps.log(`Undo a delete: ${f.name} is set aside again`);
    return { ok: true };
  });
}

/**
 * The season tick's part: a delete or an undo a restart (or a slow disk) cut is settled by what the disk holds; a file
 * in the trash for 7 days is removed for good (only the paths the trash record names, inside the trash folder).
 */
export async function asideTrashTick(deps: SeasonDeps): Promise<void> {
  const disk = deps.disk ?? realDisk;
  const now = (deps.now ?? Date.now)();
  for (const run of seasonRuns(deps.store)) {
    if (!run.files.some((f) => f.trash || f.trashing || f.untrashing)) continue;
    if (tapping.has(run.seriesId) || seasonFlightBusy(run.seriesId) || !disk.mounted(run.hold)) continue;
    let changed = false;
    for (const f of run.files.filter((x) => x.trash)) {
      const t = f.trash!;
      try {
        if (f.trashing && now - f.trashing >= PENDING_MS) {
          const [h, x] = [await disk.stat(f.held), await disk.stat(t.file)];
          if (x && !h) {
            for (const s of t.subs) if ((await disk.stat(s.from)) && !(await disk.stat(s.to))) await disk.rename(s.from, s.to);
            Object.assign(f, { end: 'trashed' });
            t.at = now;
            delete f.trashing;
            changed = true;
          } else if (h && !x) {
            for (const s of t.subs) if ((await disk.stat(s.to)) && !(await disk.stat(s.from))) await disk.rename(s.to, s.from);
            delete f.trashing;
            delete f.trash;
            changed = true;
          }
          // Both names, or neither: left as it is, State now says so.
        } else if (f.untrashing && now - f.untrashing >= PENDING_MS) {
          const [h, x] = [await disk.stat(f.held), await disk.stat(t.file)];
          if (h && !x) {
            for (const s of t.subs) if ((await disk.stat(s.to)) && !(await disk.stat(s.from))) await disk.rename(s.to, s.from);
            delete f.untrashing;
            delete f.trash;
            f.end = 'aside';
            changed = true;
          } else if (x && !h) {
            delete f.untrashing;
            changed = true;
          }
        } else if (f.end === 'trashed' && !f.trashing && !f.untrashing && now - t.at >= TRASH_KEEP_MS && disk.remove) {
          // For good: only the files the record names, and only inside the run's trash folder.
          for (const p of [t.file, ...t.subs.map((s) => s.to)]) {
            if (path.dirname(p) !== trashDirOf(run)) continue;
            if (await disk.stat(p)) await disk.remove(p);
          }
          f.end = 'deleted';
          changed = true;
          deps.log(`Delete a file set aside: ${f.name} removed from the trash for good (7 days)`);
          await disk.removeEmptyDir(t.dir).catch(() => {});
        }
      } catch {
        // The disk did not answer: the next tick.
      }
    }
    if (changed) putSeasonRun(deps.store, run, now);
  }
}

/** For the engine's episodes read by a route (hints): null when it does not answer. */
export const episodesOf = (deps: SeasonDeps, seriesId: number) => deps.engine.get<LibEpisode[]>(`/episode?seriesId=${seriesId}`, LOOK_MS).catch(() => null);
