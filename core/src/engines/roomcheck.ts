/**
 * Room before any private take (docs 6.25, design 3.5.3 "Room before a private-site take"; the plan's B7). From stage (b)
 * on, every add of Core's own from the private site (whatever a site takes by itself, packs, the owner's
 * hand pick) asks its target disk right before anything is taken from the site: `free − reserved ≥ stop line + size`
 * (free read now, the disk asked first whether it is mounted; reserved = the bytes still to come of its unfinished
 * torrents; the stop line `min(200 GB, size/10)`, K5). A read that fails is "no". No: nothing is taken (nothing of the
 * site's own limits is used): a torrent taken and then stuck on a full disk would never finish its duty, and the low-space
 * stop never stops a private one, so the refusal must come first.
 *
 * Set by server.ts (`setRoomCheck`); not set (tests, and before stage (b)): every take goes ahead, as before.
 */
import { siteIndexer } from '../sites/index.ts';
export const GB = 1e9;
/** A disk's stop line (K5): `min(200 GB, size/10)` on free bytes. */
export const stopLineOf = (sizeBytes: number) => Math.min(200 * GB, sizeBytes / 10);

/**
 * Why a take was refused, for the screen (its own words in both languages) and the log (`why`): the disk not connected,
 * its room or the download list not read, too little room (`room` and `need` in GB), or the check not answering.
 */
export type RoomCode = 'not_connected' | 'space_unread' | 'list_unread' | 'too_little' | 'unknown';
export type RoomAnswer = { ok: true } | { ok: false; disk: string; why: string; code?: RoomCode; room?: number; need?: number };
let check: (disk: string, bytes: number) => Promise<RoomAnswer> = async () => ({ ok: true });
/** Whether the check is on now (stage (b)): before it, a caller asks nothing of the engines to find a title's disk. */
let active: () => boolean = () => false;
export const setRoomCheck = (fn: (disk: string, bytes: number) => Promise<RoomAnswer>, on: () => boolean = () => true) => void ((check = fn), (active = on));
export const roomCheckOn = (): boolean => {
  try {
    return active();
  } catch {
    return true;
  }
};

/** Asks the target disk ('main' or a slug) for room for `bytes`; a check that throws is "no" (rule 6). */
export async function roomForTake(disk: string, bytes: number): Promise<RoomAnswer> {
  try {
    return await check(disk, bytes);
  } catch (err) {
    return { ok: false, disk, why: `not known (${err instanceof Error ? err.message : String(err)})`, code: 'unknown' };
  }
}

/**
 * The check itself, pure: the disk mounted and its room read now (null: not read → no), the bytes still to come of its
 * unfinished torrents (null: the list not read → no).
 */
export function judgeRoom(disk: string, bytes: number, o: { mounted: boolean; space: { size: number; free: number } | null; reserved: number | null }): RoomAnswer {
  if (!o.mounted) return { ok: false, disk, why: 'not connected', code: 'not_connected' };
  if (!o.space) return { ok: false, disk, why: 'its free room could not be read', code: 'space_unread' };
  if (o.reserved == null) return { ok: false, disk, why: 'the download list could not be read', code: 'list_unread' };
  const need = stopLineOf(o.space.size) + Math.max(0, bytes);
  const room = o.space.free - o.reserved;
  const gb = (n: number) => Math.round(n / GB);
  return room >= need ? { ok: true } : { ok: false, disk, why: `${gb(room)} GB free after what is still to come, ${gb(need)} GB needed`, code: 'too_little', room: gb(room), need: gb(need) };
}

/** The last refusals for room (`{ at, disk, why, code, bytes }`, newest last, 50 at most): State now and the report. */
export const ROOM_REFUSALS_KEY = 'room.refusals';
type Refusal = { at: number; disk: string; why: string; code?: RoomCode; bytes: number };
type Store = { get: <T>(k: string) => T | null; set: (k: string, v: unknown) => void };

/** Written by the server's check for every refusal, so one is never a mystery (7 Dec 2026). */
export function noteRoomRefusal(state: Store, a: Extract<RoomAnswer, { ok: false }>, bytes: number, now = Date.now()): void {
  const list = state.get<Refusal[]>(ROOM_REFUSALS_KEY) ?? [];
  state.set(ROOM_REFUSALS_KEY, [...list, { at: now, disk: a.disk, why: a.why, ...(a.code ? { code: a.code } : {}), bytes: Math.max(0, bytes) }].slice(-50));
}

/** State now: the refusals of the last day, and the last one with why. Nothing here should never be true: no `!!`. */
export function roomLine(get: <T>(k: string) => T | null, now: number): { machine: string; state: string; broken: string[] } {
  const day = (get<Refusal[]>(ROOM_REFUSALS_KEY) ?? []).filter((r) => now - r.at < 86_400_000 && r.at <= now + 60_000);
  const last = day.at(-1);
  const hm = (t: number) => new Date(t).toISOString().slice(11, 16);
  return {
    machine: 'Room before private takes',
    state: last ? `${day.length} in 24 h; the last ${hm(last.at)} UTC: ${last.disk}, ${last.why} (${Math.round(last.bytes / GB)} GB asked)` : 'no refusal in 24 h',
    broken: [],
  };
}

/** A row of qBittorrent's list as the room check reads it. */
export type RoomRow = { state?: string; progress?: number; save_path?: string; amount_left?: number; size?: number; total_size?: number; added_on?: number };

/** How long after its add a torrent in `checkingResumeData` is taken for a new one, not for a list still loading. */
export const FRESH_ADD_MS = 10 * 60_000;

/**
 * The bytes still to come of a disk's unfinished torrents (`diskOf` their save path), or null when the list tells
 * nothing (`tellsNothing`: qBittorrent still loading it, rule 6).
 *
 * Every torrent just added passes through `checkingResumeData` for a moment (libtorrent checks its resume data first; with
 * many torrents and a busy disk, seconds). Read as "the list is still loading", that refused every private take made
 * right after another add (7 Dec 2026: a season pack refused three seconds after the one before, "Shelf1 has too little
 * room" with 4.8 TB free). Such a row added in the last `FRESH_ADD_MS` is a new add: the list is whole, and the row counts
 * by its whole size (its bytes still to come are not said yet: more, never less). A row loading that was added before
 * (qBittorrent's own start) still tells nothing.
 */
export function reservedOn<R extends RoomRow>(list: R[] | null, disk: string, o: { diskOf: (p: string) => string | null; tellsNothing: (list: R[]) => boolean; now?: number }): number | null {
  if (!list) return null;
  const now = o.now ?? Date.now();
  const fresh = (t: R) => t.state === 'checkingResumeData' && typeof t.added_on === 'number' && t.added_on > 0 && now - t.added_on * 1000 < FRESH_ADD_MS && t.added_on * 1000 - now < 60_000;
  const rest = list.filter((t) => !fresh(t));
  if (rest.length ? o.tellsNothing(rest) : !list.length && o.tellsNothing(list)) return null;
  const left = (t: R) => Math.max(0, t.amount_left ?? 0, fresh(t) ? Math.max(t.size ?? 0, 0) : 0);
  return list.filter((t) => (t.progress ?? 0) < 1 && o.diskOf(t.save_path ?? '') === disk).reduce((n, t) => n + left(t), 0);
}

/** The error a refused take throws: its disk's label goes to the screen (`notTaken.noRoom`). */
export class NoRoomError extends Error {
  constructor(public disk: string, public why: string, public code?: RoomCode, public room?: number, public need?: number) {
    super(`no_room_private:${disk}`);
  }
  static of(a: Extract<RoomAnswer, { ok: false }>) {
    return new NoRoomError(a.disk, a.why, a.code, a.room, a.need);
  }
}

/** A refusal's answer to a page: the code its screen knows, and why (the screen says it in its own words). */
export const noRoomBody = (a: { disk: string; why: string; code?: RoomCode; room?: number; need?: number }) => ({ error: `no_room_private:${a.disk}`, why: a.why, code: a.code ?? 'unknown', ...(a.room != null ? { room: a.room } : {}), ...(a.need != null ? { need: a.need } : {}) });

type Arr = { get: <T>(p: string, ms?: number) => Promise<T> };
/**
 * Room before a grab through the engines' release list (review, Nov 27): the hand grab of a version, the title page's
 * season pack, automatic season packs, the no-source machine's grabs. Only a release of the private site is asked
 * about (its indexer by name; not said: the engine's indexer of that id; not known: counted as the private site's, rule
 * 5); its target is the title's disk (its path in the engine; not read: no). Before stage (b): ok, nothing asked.
 */
export async function roomForGrab(
  engine: Arr,
  o: { indexer?: string | null; indexerId?: number; size?: number | null; movieId?: number | null; seriesId?: number | null; episodeId?: number | null },
  diskOf: (p: string) => string | null,
): Promise<RoomAnswer> {
  if (!roomCheckOn()) return { ok: true };
  const name = o.indexer ?? (o.indexerId != null ? ((await engine.get<{ name?: string }>(`/indexer/${o.indexerId}`, 20_000).catch(() => null))?.name ?? null) : null);
  if (name != null && !siteIndexer(name)) return { ok: true };
  let p: string | null = null;
  if (o.movieId) p = (await engine.get<{ path?: string }>(`/movie/${o.movieId}`, 20_000).catch(() => null))?.path ?? null;
  else {
    const series = o.seriesId ?? (o.episodeId ? ((await engine.get<{ seriesId?: number }>(`/episode/${o.episodeId}`, 20_000).catch(() => null))?.seriesId ?? null) : null);
    if (series) p = (await engine.get<{ path?: string }>(`/series/${series}`, 20_000).catch(() => null))?.path ?? null;
  }
  const disk = p ? diskOf(p) : null;
  if (!disk) return { ok: false, disk: 'its disk', why: "the title's disk could not be read" };
  return roomForTake(disk, Math.max(0, o.size ?? 0));
}
