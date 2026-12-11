/**
 * The Plex part of a library disk's rename (system/diskrename.ts): what Plex has on the disk is written down BEFORE
 * anything changes (the snapshot), the new folder is added beside the old one, one movie and one episode per kind are
 * scanned first (the rehearsal), then the whole of it, and every title is checked against the snapshot. Only then is the
 * old folder taken out. The rule "add, scan, check, then remove" is Plex's own way of moving media to a new place: with
 * automatic trash emptying off, a title found again at another folder of the same library keeps its key, so what was
 * watched, where it was stopped and when it was added stay.
 *
 * "Kept" means the SAME part (Plex keeps the owner's sound and subtitle choices per part, and Core's own memories are
 * keyed by part too): the same rating key, the same media and part ids, the part's file now under the new mount. A new
 * item is not kept, and the rename goes back. A new part beside the old is kept in the whole scan only when it is the
 * same item and what the owner cares about is as before (`watchKept`: watched, where it was stopped, when it was added:
 * Plex keeps these on the item, not on the part); the old part, whose file is then outside every folder of the library,
 * goes with Plex's own trash emptying (the owner's choice for `autoEmptyTrash`, given back at the end). The owner's
 * main disk, Nov 26: 34 of 4471 titles always came back by a new part, and the whole rename went back for them.
 *
 * Plex is read here and written only through `oneFolderWriter` (the folder lists) and its scan requests. Core never
 * deletes a Plex item: a delete of an item whose files exist deletes the files.
 */
import type { PlexSection } from './plex.ts';
import { oneFolderWriter } from './folderwriter.ts';
import { mapPath } from '../system/renamepaths.ts';

export interface RenamePlex {
  sections(): Promise<PlexSection[]>;
  setFolders(section: PlexSection, locations: string[]): Promise<void>;
  refreshSection(key: string, folder?: string): Promise<void>;
  cancelActivity(uuid: string): Promise<void>;
  prefs(): Promise<Record<string, string>>;
  setPrefs(values: Record<string, string>): Promise<void>;
  readLong<T>(p: string, timeoutMs: number): Promise<T>;
}

/** Plex's own settings the rename owns for its length (its "scan by itself" and "empty the trash after a scan"). */
export const RENAME_PREFS = ['autoEmptyTrash', 'FSEventLibraryUpdatesEnabled', 'FSEventLibraryPartialScanEnabled', 'ScheduledLibraryUpdatesEnabled'];

export type PartOutcome = 'same_part' | 'new_part_beside_old' | 'new_item' | 'not_found';

export interface SnapPart {
  id: number;
  file: string;
  /** The selected sound and subtitle stream ids (rehearsal items only: read one by one). */
  audio?: number | null;
  sub?: number | null;
}
export interface SnapItem {
  key: string;
  kind: 'movie' | 'episode';
  section: string;
  guid?: string;
  addedAt?: number;
  viewCount?: number;
  viewOffset?: number;
  lastViewedAt?: number;
  media: { id: number; parts: SnapPart[] }[];
  /** An episode's show and season. */
  show?: string;
  season?: string;
}
export interface SnapParent {
  key: string;
  addedAt?: number;
  leafCount?: number;
  viewedLeafCount?: number;
}
export interface Snapshot {
  at: number;
  from: string;
  sections: { key: string; title: string; type: string; locations: string[] }[];
  items: SnapItem[];
  parents: SnapParent[];
  /** Each library's Recently added (first 50 keys) and On Deck, in order. */
  recent: Record<string, string[]>;
  deck: Record<string, string[]>;
  /** The rehearsal items: one movie and one episode per library kind on the disk. */
  tries: { key: string; kind: 'movie' | 'episode' }[];
}

type Raw = {
  ratingKey?: string;
  guid?: string;
  type?: string;
  addedAt?: number;
  viewCount?: number;
  viewOffset?: number;
  lastViewedAt?: number;
  leafCount?: number;
  viewedLeafCount?: number;
  parentRatingKey?: string;
  grandparentRatingKey?: string;
  Media?: { id?: number; Part?: { id?: number; file?: string; Stream?: { id?: number; streamType?: number; selected?: boolean }[] }[] }[];
};
type Container = { MediaContainer?: { Metadata?: Raw[] } };

export const under = (p: string, mount: string) => p === mount || p.startsWith(`${mount}/`);

const LIST_MS = 3 * 60_000;
const ONE_MS = 20_000;

/** The libraries that have a folder under `mount`, and whether one of them is music or photos (refused). */
export function sectionsOn(sections: PlexSection[], mount: string): { ours: PlexSection[]; otherKind: boolean } {
  const ours = sections.filter((s) => s.locations.some((l) => under(l, mount)));
  return { ours: ours.filter((s) => s.type === 'movie' || s.type === 'show'), otherKind: ours.some((s) => s.type !== 'movie' && s.type !== 'show') };
}

const itemOf = (r: Raw, section: string, kind: 'movie' | 'episode'): SnapItem => ({
  key: String(r.ratingKey),
  kind,
  section,
  guid: r.guid,
  addedAt: r.addedAt,
  viewCount: r.viewCount,
  viewOffset: r.viewOffset,
  lastViewedAt: r.lastViewedAt,
  media: (r.Media ?? []).map((m) => ({ id: Number(m.id), parts: (m.Part ?? []).map((p) => ({ id: Number(p.id), file: String(p.file ?? '') })) })),
  ...(kind === 'episode' ? { show: r.grandparentRatingKey, season: r.parentRatingKey } : {}),
});

const filesOf = (i: SnapItem) => i.media.flatMap((m) => m.parts.map((p) => p.file));

/** Every movie or episode of one library, as Plex lists it now. */
export async function listItems(plex: RenamePlex, s: { key: string; type: string }): Promise<SnapItem[]> {
  const kind = s.type === 'movie' ? 'movie' : 'episode';
  const r = await plex.readLong<Container>(`/library/sections/${s.key}/all?type=${kind === 'movie' ? 1 : 4}&includeGuids=1`, LIST_MS);
  return (r?.MediaContainer?.Metadata ?? []).filter((x) => x.ratingKey).map((x) => itemOf(x, s.key, kind));
}

async function listParents(plex: RenamePlex, s: { key: string }): Promise<SnapParent[]> {
  const out: SnapParent[] = [];
  for (const type of [2, 3]) {
    const r = await plex.readLong<Container>(`/library/sections/${s.key}/all?type=${type}`, LIST_MS);
    for (const x of r?.MediaContainer?.Metadata ?? []) if (x.ratingKey) out.push({ key: x.ratingKey, addedAt: x.addedAt, leafCount: x.leafCount, viewedLeafCount: x.viewedLeafCount });
  }
  return out;
}

async function keysOf(plex: RenamePlex, p: string): Promise<string[]> {
  const r = await plex.readLong<Container>(p, ONE_MS);
  return (r?.MediaContainer?.Metadata ?? []).map((x) => String(x.ratingKey));
}

export const recentlyAdded = (plex: RenamePlex, key: string) => keysOf(plex, `/library/sections/${key}/recentlyAdded?X-Plex-Container-Start=0&X-Plex-Container-Size=50`);
export const onDeck = (plex: RenamePlex, key: string) => keysOf(plex, `/library/sections/${key}/onDeck`);

/** One item read again, with its streams (null: Plex has no such item now). */
export async function readItem(plex: RenamePlex, key: string, section: string, kind: 'movie' | 'episode'): Promise<SnapItem | null> {
  let r: Container;
  try {
    r = await plex.readLong<Container>(`/library/metadata/${key}`, ONE_MS);
  } catch (err) {
    if (/\b404\b/.test(String(err))) return null;
    throw err;
  }
  const raw = r?.MediaContainer?.Metadata?.[0];
  if (!raw) return null;
  const it = itemOf(raw, section, kind);
  // The selected sound (2) and subtitle (3) per part: Plex keeps the owner's choice there.
  for (const [mi, m] of (raw.Media ?? []).entries())
    for (const [pi, p] of (m.Part ?? []).entries()) {
      const sel = (t: number) => p.Stream?.find((x) => x.streamType === t && x.selected)?.id ?? null;
      it.media[mi].parts[pi].audio = sel(2);
      it.media[mi].parts[pi].sub = sel(3);
    }
  return it;
}

/**
 * The snapshot of everything Plex has on the disk at `from`, and the rehearsal items. Throws when Plex does not answer
 * (the caller turns back: nothing is renamed yet).
 */
export async function takeSnapshot(plex: RenamePlex, from: string, now = Date.now()): Promise<Snapshot> {
  const { ours } = sectionsOn(await plex.sections(), from);
  const snap: Snapshot = { at: now, from, sections: ours.map((s) => ({ key: s.key, title: s.title, type: s.type, locations: [...s.locations] })), items: [], parents: [], recent: {}, deck: {}, tries: [] };
  for (const s of ours) {
    const items = (await listItems(plex, s)).filter((i) => filesOf(i).some((f) => under(f, from)));
    snap.items.push(...items);
    if (s.type === 'show') {
      const keep = new Set(items.flatMap((i) => [i.show, i.season]).filter(Boolean));
      snap.parents.push(...(await listParents(plex, s)).filter((p) => keep.has(p.key)));
    }
    snap.recent[s.key] = await recentlyAdded(plex, s.key);
    snap.deck[s.key] = await onDeck(plex, s.key);
  }
  // One movie and one episode per kind of library on the disk: one part, under the disk, watched or begun when there is one.
  for (const kind of ['movie', 'episode'] as const) {
    const fit = snap.items.filter((i) => i.kind === kind && i.media.length === 1 && i.media[0].parts.length === 1 && under(i.media[0].parts[0].file, from));
    const pick = fit.find((i) => (i.viewCount ?? 0) > 0 || (i.viewOffset ?? 0) > 0) ?? fit[0];
    if (!pick) continue;
    const full = await readItem(plex, pick.key, pick.section, kind);
    if (full) Object.assign(pick.media[0].parts[0], { audio: full.media[0]?.parts[0]?.audio ?? null, sub: full.media[0]?.parts[0]?.sub ?? null });
    snap.tries.push({ key: pick.key, kind });
  }
  return snap;
}

/**
 * How one snapshot item stands now (`now`: the item as Plex has it under the same key, or null), with `others` the
 * library's items under other keys (to tell "made again" from "not found yet"). Only `same_part` counts as kept.
 */
export function partOutcome(snap: SnapItem, now: SnapItem | null, others: SnapItem[], from: string, to: string, streams = false): PartOutcome {
  const snapParts = snap.media.flatMap((m) => m.parts.map((p) => ({ media: m.id, ...p })));
  const rel = new Set(snapParts.map((p) => mapPath(p.file, from, to)));
  const madeAgain = () => others.some((o) => o.key !== snap.key && ((snap.guid && o.guid === snap.guid && !o.guid.startsWith('local://')) || filesOf(o).some((f) => rel.has(f))));
  if (!now) return madeAgain() ? 'new_item' : 'not_found';
  const nowParts = now.media.flatMap((m) => m.parts.map((p) => ({ media: m.id, ...p })));
  // A part of the new folder under a new id, beside the old one: the owner's per-file choices would be lost.
  if (nowParts.some((p) => !snapParts.some((s) => s.id === p.id) && rel.has(p.file))) return 'new_part_beside_old';
  const kept = snapParts.every((s) => {
    const p = nowParts.find((x) => x.id === s.id && x.media === s.media);
    if (!p || p.file !== mapPath(s.file, from, to)) return false;
    return !streams || ((s.audio ?? null) === (p.audio ?? null) && (s.sub ?? null) === (p.sub ?? null));
  });
  if (kept) return 'same_part';
  return madeAgain() ? 'new_item' : 'not_found';
}

/** What a watched title must keep (a viewing during the scan may only add to it). */
export function watchKept(snap: SnapItem, now: SnapItem): boolean {
  if (snap.addedAt !== now.addedAt) return false;
  if ((now.viewCount ?? 0) < (snap.viewCount ?? 0)) return false;
  if ((now.lastViewedAt ?? 0) < (snap.lastViewedAt ?? 0)) return false;
  // Where it was stopped: the same, unless it was watched again since.
  if ((now.lastViewedAt ?? 0) === (snap.lastViewedAt ?? 0) && (now.viewOffset ?? 0) !== (snap.viewOffset ?? 0)) return false;
  return true;
}

/**
 * Recently added, as it should stand: the titles of the snapshot's list that are still in today's list, in the same
 * order among themselves. A title Plex added again (its date made new) moves to the top and is caught. What the engines
 * did meanwhile is left out (`skip`: new imports, upgraded or deleted titles and the seasons and shows they belong to),
 * and so is a title that fell off the end of the list or was removed.
 */
export function recentKept(before: string[], now: string[], skip: Set<string>): boolean {
  const a = before.filter((k) => !skip.has(k) && now.includes(k));
  const b = now.filter((k) => !skip.has(k) && before.includes(k));
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** Keys in Recently added now that are neither in the snapshot's list nor snapshot titles: new imports. */
export function newKeys(before: string[], now: string[], known: Set<string>): Set<string> {
  return new Set(now.filter((k) => !before.includes(k) && !known.has(k)));
}

/**
 * The keys whose place in Recently added the engines explain (the engines run from the start of Plex's part on, often
 * for hours): a title new since the snapshot, a snapshot title with a part the snapshot did not have (an upgrade) or no
 * longer listed (deleted), and the season and show of each. A title made again is judged by its parts, not here.
 */
export function recentExplained(snap: Snapshot, sectionKey: string, now: SnapItem[]): Set<string> {
  const out = new Set<string>();
  const add = (i: SnapItem) => [i.key, i.show, i.season].forEach((k) => k && out.add(k));
  const byKey = new Map(snap.items.filter((i) => i.section === sectionKey).map((i) => [i.key, i]));
  for (const i of now) {
    const before = byKey.get(i.key);
    const ids = new Set(before?.media.flatMap((m) => m.parts.map((p) => p.id)) ?? []);
    if (!before || i.media.some((m) => m.parts.some((p) => !ids.has(p.id)))) add(i);
  }
  for (const b of byKey.values()) if (!now.some((i) => i.key === b.key)) add(b);
  return out;
}

/** Recently added of one library judged (null: Plex did not answer; nothing is judged on no answer). */
export async function recentHolds(plex: RenamePlex, snap: Snapshot, sectionKey: string, now: SnapItem[]): Promise<boolean | null> {
  const list = await recentlyAdded(plex, sectionKey).catch(() => null);
  if (!list) return null;
  const before = snap.recent[sectionKey] ?? [];
  const skip = new Set([...newKeys(before, list, new Set(snap.items.map((i) => i.key))), ...recentExplained(snap, sectionKey, now)]);
  return recentKept(before, list, skip);
}

/** Adds `toMount + rest` beside each folder under `fromMount`, in the same order; one library, read back. */
export async function addBeside(plex: RenamePlex, sectionKey: string, from: string, to: string): Promise<{ added: boolean; oldDropped: boolean }> {
  return oneFolderWriter(async () => {
    const before = (await plex.sections()).find((s) => s.key === sectionKey);
    if (!before) throw new Error('plex_section_gone');
    const want: string[] = [];
    for (const l of before.locations) {
      want.push(l);
      if (under(l, from) && !before.locations.includes(mapPath(l, from, to))) want.push(mapPath(l, from, to));
    }
    if (want.length !== before.locations.length) await plex.setFolders(before, want);
    const after = (await plex.sections()).find((s) => s.key === sectionKey);
    if (!after) throw new Error('plex_no_answer');
    const added = before.locations.filter((l) => under(l, from)).every((l) => after.locations.includes(mapPath(l, from, to)));
    if (!added) throw new Error('plex_not_added');
    // Plex may drop a folder that no longer exists on the Mac on such a change: it is not put back (it would only be
    // dropped again); automatic trash emptying is off, and the checks decide whether Plex found its titles again.
    const oldDropped = before.locations.some((l) => under(l, from) && !after.locations.includes(l));
    return { added, oldDropped };
  });
}

/** Puts back the old folders (under `from`) a library had in the snapshot, beside whatever it has now; read back. */
export async function putBackOld(plex: RenamePlex, snapSection: { key: string; locations: string[] }, from: string): Promise<boolean> {
  return oneFolderWriter(async () => {
    const now = (await plex.sections()).find((s) => s.key === snapSection.key);
    if (!now) return false;
    const missing = snapSection.locations.filter((l) => under(l, from) && !now.locations.includes(l));
    if (!missing.length) return true;
    await plex.setFolders(now, [...now.locations, ...missing]);
    const after = (await plex.sections()).find((s) => s.key === snapSection.key);
    return !!after && missing.every((l) => after.locations.includes(l));
  });
}

/** Plex's scans now: `{ any, pct }` (pct: the lowest progress among them, when said). */
export async function scansNow(plex: RenamePlex): Promise<{ any: boolean; pct: number | null; ids: { uuid: string; cancellable: boolean }[] }> {
  const r = await plex.readLong<{ MediaContainer?: { Activity?: { uuid: string; type: string; progress?: number; cancellable?: boolean }[] } }>('/activities', ONE_MS);
  const scans = (r?.MediaContainer?.Activity ?? []).filter((a) => /library\.(update|refresh)/.test(a.type));
  return { any: scans.length > 0, pct: scans.length ? Math.min(...scans.map((a) => Math.round(a.progress ?? 0))) : null, ids: scans.map((a) => ({ uuid: a.uuid, cancellable: !!a.cancellable })) };
}

/** A snapshot title the whole scan did not find by its own part (for the record and the report: keys, never names). */
export interface NotSame {
  key: string;
  kind: 'movie' | 'episode';
  outcome: PartOutcome;
  /** Watched, where it was stopped and when it was added as before (null: Plex lists no item under the key). */
  watchSame: boolean | null;
}

export interface ScanCheck {
  /** Kept titles, those found by a new part beside the old with their watched state as before included. */
  kept: number;
  /** Of `kept`: found by a new part beside the old (the old part goes with Plex's trash emptying). */
  keptNewPart: number;
  /** Every title not found by its own part, kept or not. */
  notSame: NotSame[];
  notKept: number;
  notFound: number;
  /** Titles gone from the disk meanwhile (removed by the engines): counted apart. */
  apart: number;
  /** Titles new since the snapshot (imports): counted apart. */
  newSince: number;
  why?: 'plex_new_part' | 'plex_made_again' | 'plex_recent_changed';
  /** Folders (at the new name) still to be scanned, for one more partial scan. */
  again: string[];
}

/**
 * Every snapshot item checked against what Plex lists now (one read per library). `exists(file)`: whether a file is on
 * the disk (a part still under the old mount whose file is under the new one is "not found yet"; one with no file at all
 * was removed by the engines and is counted apart).
 */
export async function checkAll(plex: RenamePlex, snap: Snapshot, to: string, exists: (file: string) => boolean): Promise<ScanCheck> {
  const res: ScanCheck = { kept: 0, keptNewPart: 0, notSame: [], notKept: 0, notFound: 0, apart: 0, newSince: 0, again: [] };
  const known = new Set(snap.items.map((i) => i.key));
  for (const s of snap.sections) {
    const now = await listItems(plex, s);
    const byKey = new Map(now.map((i) => [i.key, i]));
    const others = now.filter((i) => !known.has(i.key));
    for (const it of snap.items.filter((i) => i.section === s.key)) {
      const cur = byKey.get(it.key) ?? null;
      const o = partOutcome(it, cur, others, snap.from, to);
      const watchSame = cur ? watchKept(it, cur) : null;
      if (o !== 'same_part' || !watchSame) res.notSame.push({ key: it.key, kind: it.kind, outcome: o, watchSame });
      if (o === 'same_part') {
        if (!watchSame) (res.notKept++, (res.why ??= 'plex_made_again'));
        else res.kept++;
      } else if (o === 'new_part_beside_old') {
        // The same item, found again by a new part: kept when nothing the owner sees on it changed.
        if (watchSame) (res.kept++, res.keptNewPart++);
        else (res.notKept++, (res.why = 'plex_new_part'));
      } else if (o === 'new_item') (res.notKept++, (res.why ??= 'plex_made_again'));
      else if (filesOf(it).every((f) => !exists(mapPath(f, snap.from, to)))) res.apart++;
      else {
        res.notFound++;
        for (const f of filesOf(it)) {
          const dir = mapPath(f, snap.from, to).replace(/\/[^/]*$/, '');
          if (!res.again.includes(dir)) res.again.push(dir);
        }
      }
    }
    // New imports onto this disk since the snapshot (not a title made again): counted apart.
    const fresh = others.filter((o) => filesOf(o).some((f) => under(f, to)) && !snap.items.some((i) => partOutcome(i, null, [o], snap.from, to) === 'new_item'));
    res.newSince += fresh.length;
    if ((await recentHolds(plex, snap, s.key, now)) === false) res.why ??= 'plex_recent_changed';
  }
  return res;
}

export interface BackCheck {
  /** Titles with a file on the disk that Plex does not list under the old name yet. */
  missing: number;
  /** Snapshot titles none of whose files is on the disk any more (the engines deleted or upgraded them): not waited for. */
  gone: number;
  /** Titles found under the old name, but not by the same key and part (Plex made a new part or item for the file). */
  moved: number;
}

/**
 * The way back's check, before the new folders go out of Plex: every file of the disk that Plex knows of (a snapshot
 * title's, or one the engines brought while the disk bore the new name) is listed under the old name. Judged by the
 * files on the disk, so that a title the engines upgraded or deleted meanwhile is not waited for for ever. `exists` must
 * only be asked while the disk is mounted under the old name (the caller checks: a disk away is not "every file gone").
 */
export async function backCheck(plex: RenamePlex, snap: Snapshot, to: string, exists: (file: string) => boolean): Promise<BackCheck> {
  const from = snap.from;
  const res: BackCheck = { missing: 0, gone: 0, moved: 0 };
  for (const s of snap.sections) {
    const now = await listItems(plex, s);
    const byKey = new Map(now.map((i) => [i.key, i]));
    const listedOld = new Set(now.flatMap(filesOf).filter((f) => under(f, from)));
    const missing = new Set<string>();
    for (const it of snap.items.filter((i) => i.section === s.key)) {
      const live = it.media.flatMap((m) => m.parts).filter((p) => under(p.file, from) && exists(p.file));
      if (!live.length) {
        res.gone++;
        continue;
      }
      if (live.some((p) => !listedOld.has(p.file))) {
        missing.add(it.key);
        continue;
      }
      const cur = byKey.get(it.key)?.media.flatMap((m) => m.parts) ?? [];
      if (!live.every((p) => cur.some((c) => c.id === p.id && c.file === p.file))) res.moved++;
    }
    // A part listed only under the new name whose file is on the disk (an upgrade, an import): found under the old name first.
    for (const i of now) if (filesOf(i).some((f) => under(f, to) && exists(mapPath(f, to, from)) && !listedOld.has(mapPath(f, to, from)))) missing.add(i.key);
    res.missing += missing.size;
  }
  return res;
}
