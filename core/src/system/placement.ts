/**
 * "Automatic": which library disk a NEW film or show is put on (settings `newItemsDisk: 'auto'`). The disk with the most
 * free room, among those that can take it now. Only a new title: a new episode or season of a show already in the
 * library goes where its show is (Sonarr keeps the show's own folder; nothing here is asked).
 *
 * Pure: what each disk is (mounted, busy, its size and free room) is read by the caller right before it asks
 * (`LibraryDisks.newItemsFolder`), never kept for longer than that one add.
 */

export const GB = 1e9;
/** What a new title is counted as taking, before its files are there: so a burst of adds does not all land on one disk. */
export const ESTIMATE: Record<'movie' | 'tv', number> = { movie: 15 * GB, tv: 60 * GB };
/** How long an add is counted against its disk (the free room the Mac says does not drop until the files are imported). */
export const TALLY_MS = 10 * 60_000;
/** Room always left free on a disk: a tenth of it, and never less than 200 GB. */
export const FLOOR_MIN = 200 * GB;
/**
 * An extra disk smaller than this is taken for a small fast disk (an SSD) and not filled by itself. Nothing in the
 * settings says which disk is an SSD (the Mac says so only to the erase's questions), so size alone decides: under
 * 8 TB, counted as 7.5 TB so that an 8 TB disk's own overhead does not leave it out. The main disk is never left out
 * for its size (it is where everything went before this).
 */
export const SMALL_BELOW = 7.5e12;

export const floorOf = (sizeBytes: number) => Math.max(FLOOR_MIN, sizeBytes / 10);

export interface PlaceDisk {
  slug: string;
  /** Connected now (`volumeMounted`, read right before). */
  mounted: boolean;
  /** Why the disk is busy now (disconnected on purpose, a rename, a move to or from it), null: it is not. */
  busy: string | null;
  /** A disk-health warning stands for it. */
  warned: boolean;
  /** From `statfs`, right before; null: it could not be read. */
  sizeBytes: number | null;
  freeBytes: number | null;
}

export interface Placement {
  slug: string;
  /** Free room of the chosen disk, less what is counted for recent adds (null: the fallback to Main). */
  free: number | null;
  /** Every disk that could take it, with its counted free room, in order. */
  eligible: { slug: string; free: number }[];
  /** Every disk left out, and why. */
  skipped: { slug: string; why: string }[];
  /** Set when no disk could take it: the title goes to Main, as before. */
  fallback?: string;
}

/**
 * The disk with the most free bytes, after what recent adds are counted for (`tally`) and the room this one needs; a
 * tie goes to Main, then to the first in the stored order (`disks` comes in that order, Main first). None: Main.
 */
export function pickDisk(disks: PlaceDisk[], kind: 'movie' | 'tv', tally: Map<string, number> = new Map()): Placement {
  const need = ESTIMATE[kind];
  const eligible: { slug: string; free: number }[] = [];
  const skipped: { slug: string; why: string }[] = [];
  for (const d of disks) {
    const main = d.slug === 'main';
    const why = !d.mounted
      ? 'not connected'
      : d.busy
        ? d.busy
        : d.warned
          ? 'health warning'
          : d.sizeBytes == null || d.freeBytes == null || d.sizeBytes <= 0
            ? 'space not read'
            : !main && d.sizeBytes < SMALL_BELOW
              ? 'small fast disk'
              : d.freeBytes - (tally.get(d.slug) ?? 0) - need < floorOf(d.sizeBytes)
                ? 'below the room kept free'
                : null;
    if (why) skipped.push({ slug: d.slug, why });
    else eligible.push({ slug: d.slug, free: d.freeBytes! - (tally.get(d.slug) ?? 0) });
  }
  // A stable sort keeps Main first and then the stored order on a tie.
  const best = [...eligible].sort((a, b) => b.free - a.free)[0];
  if (!best) return { slug: 'main', free: null, eligible, skipped, fallback: 'no disk can take it' };
  return { slug: best.slug, free: best.free, eligible, skipped };
}

/** The log's line for one add, by disk slug only (never a title). */
export function placementSaid(kind: 'movie' | 'tv', p: Placement): string {
  const gb = (n: number) => `${Math.round(n / GB)} GB`;
  const others = [...p.eligible.filter((e) => e.slug !== p.slug).map((e) => `${e.slug} ${gb(e.free)}`), ...p.skipped.map((s) => `${s.slug} ${s.why}`)];
  const what = kind === 'movie' ? 'film' : 'show';
  return p.fallback
    ? `New title: ${what} placed on main (${p.fallback}; others: ${others.join(', ') || 'none'})`
    : `New title: ${what} placed on ${p.slug} (most free: ${gb(p.free!)}; others: ${others.join(', ') || 'none'})`;
}

/** The stored record of the last choices (`disks.placement`), for State now and the report. */
export const PLACEMENT_KEY = 'disks.placement';
export interface PlacementRecord {
  last: { at: number; kind: 'movie' | 'tv'; slug: string; mode: string; free: number | null; fallback?: string; skipped?: { slug: string; why: string }[] }[];
}

/**
 * State now's line "Placement": where new titles go (the setting), and in "Automatic" the last choice with its time. A
 * chosen disk that is not a library disk any more is marked: new titles then go to Main without anybody choosing it.
 */
export function placementLine(mode: string, slugs: string[], rec: PlacementRecord | null, now: number): { machine: string; state: string; since?: string; detail?: string; broken: string[] } {
  const broken: string[] = [];
  if (mode !== 'main' && mode !== 'auto' && !slugs.includes(mode)) broken.push(`new titles are set to go to "${mode}", which is not a library disk: they go to the main disk`);
  const state = mode === 'auto' ? 'automatic (the disk with the most room)' : mode === 'main' ? 'main disk' : `disk ${mode}`;
  const last = rec?.last.at(-1);
  if (mode !== 'auto' || !last) return { machine: 'Placement', state, broken };
  const ago = Math.round((now - last.at) / 60_000);
  const falls = rec!.last.filter((x) => x.fallback).length;
  const what = last.kind === 'movie' ? 'film' : 'show';
  const detail = [
    `last: ${what} on ${last.slug} ${ago} min ago${last.fallback ? ` (${last.fallback})` : last.free != null ? ` (most free: ${Math.round(last.free / GB)} GB)` : ''}`,
    falls ? `${falls} of the last ${rec!.last.length} went to main for want of a disk that could take them` : '',
  ].filter(Boolean);
  return { machine: 'Placement', state, since: new Date(last.at).toISOString(), detail: detail.join('; '), broken };
}

/** The report's section: the setting and the last choices, by disk slug only. */
export function placementSection(mode: string, rec: PlacementRecord | null): string {
  const lines = [`new titles: ${mode === 'auto' ? 'automatic (the disk with the most room)' : mode}`];
  for (const x of rec?.last ?? []) {
    const skipped = x.skipped?.map((s) => `${s.slug} ${s.why}`).join(', ');
    lines.push(`  ${new Date(x.at).toISOString()} ${x.kind === 'movie' ? 'film' : 'show'} → ${x.slug}${x.fallback ? ` (${x.fallback})` : x.free != null ? ` (free ${Math.round(x.free / GB)} GB)` : ''}${skipped ? `; skipped: ${skipped}` : ''}`);
  }
  if (!rec?.last.length) lines.push('  no title placed automatically yet');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// Stage (b) (docs 6.25, design 3.6): `placeFor`, the rule once an extra disk takes downloads. Before that, `pickDisk`
// above (place-312's "Automatic", import by copy) is all there is, unchanged.

/** What a new title is counted as taking in stage (b), until its torrent's own bytes still to come take over (L3). */
export const ESTIMATE_B: Record<'movie' | 'tv', number> = { movie: 25 * GB, tv: 150 * GB };
/** How long a title homed on a disk is counted by its estimate while nothing of it is in the engine's queue (K10). */
export const RESERVE_MS = 6 * 3_600_000;

export type Origin = 'owner' | 'list' | 'telegram' | 'core-own' | 'organize' | 're-point';
export type DiskDownloadsState = 'on' | 'off' | 'closed' | 'draining';
export interface DiskIn extends PlaceDisk {
  /** Main: always `on`. A disk whose clients are parked counts as `closed` here (its grabs would land on Main). */
  downloads: DiskDownloadsState;
  /** Bytes still to come of its unfinished torrents, and the estimates of titles homed on it lately (`reservedOf`). */
  reserved: number;
}
export interface PlaceIn {
  kind: 'movie' | 'tv';
  origin: Origin;
  /** An existing show's disk: an episode or season follows its show. */
  showDisk: string | null;
  /** "Put new items here" when it is not Automatic ('main' or a slug); null: Automatic. */
  override: string | null;
  /** Null: the disks could not be read. */
  disks: DiskIn[] | null;
}
export type PlaceWhy = 'show' | 'override' | 'most-room' | 'core-own' | 'organize';
export type PlaceOut =
  | { disk: string; why: PlaceWhy; room: number | null; eligible: { slug: string; room: number }[]; skipped: { slug: string; why: string }[] }
  | { disk: null; why: 'no-room' | 'no-disk-known'; eligible: { slug: string; room: number }[]; skipped: { slug: string; why: string }[] };

/** Room a disk has for one more title: free, less what it keeps free (a tenth, at least 200 GB), reserved, and the title. */
export const roomOf = (d: Pick<DiskIn, 'sizeBytes' | 'freeBytes' | 'reserved'>, kind: 'movie' | 'tv') =>
  d.sizeBytes == null || d.freeBytes == null ? null : d.freeBytes - floorOf(d.sizeBytes) - d.reserved - ESTIMATE_B[kind];

/**
 * Where a new title goes from stage (b) on (design 3.6, as the lead ruled on Nov 26, L1): rule 1 an existing show's
 * disk; rule 2 Organize's and Core's own adds on Main; rule 3 his chosen disk while it can take it; rule 5 the most room
 * among the disks that can (films and shows alike: the design's rule 4b, "films stay on Main", is dropped; rule 4,
 * the fast disk, never fires: it never takes downloads in this scope); rule 6 none: `no-room`, or `no-disk-known` when
 * no disk's room could be read. Never a guess. Pure.
 */
export function placeFor(p: PlaceIn): PlaceOut {
  const eligible: { slug: string; room: number }[] = [];
  const skipped: { slug: string; why: string }[] = [];
  if (p.showDisk) return { disk: p.showDisk, why: 'show', room: null, eligible, skipped };
  if (p.origin === 'organize') return { disk: 'main', why: 'organize', room: null, eligible, skipped };
  if (p.origin === 'core-own') return { disk: 'main', why: 'core-own', room: null, eligible, skipped };
  if (!p.disks || !p.disks.length || p.disks.every((d) => d.sizeBytes == null || d.freeBytes == null)) return { disk: null, why: 'no-disk-known', eligible, skipped };
  for (const d of p.disks) {
    const main = d.slug === 'main';
    const room = roomOf(d, p.kind);
    const why = !d.mounted
      ? 'not connected'
      : d.busy
        ? d.busy
        : d.warned
          ? 'health warning'
          : !main && d.downloads !== 'on'
            ? `downloads ${d.downloads}`
            : room == null || d.sizeBytes! <= 0
              ? 'space not read'
              : !main && d.sizeBytes! < SMALL_BELOW
                ? 'small fast disk'
                : room <= 0
                  ? 'below the room kept free'
                  : null;
    if (why) skipped.push({ slug: d.slug, why });
    else eligible.push({ slug: d.slug, room: room! });
  }
  if (p.override) {
    const o = eligible.find((e) => e.slug === p.override);
    if (o) return { disk: o.slug, why: 'override', room: o.room, eligible, skipped };
  }
  // Ties (equal room only): a disk that is not Main first, then the stored order.
  const best = [...eligible].sort((a, b) => b.room - a.room || (a.slug === 'main' ? 1 : 0) - (b.slug === 'main' ? 1 : 0))[0];
  if (!best) return { disk: null, why: 'no-room', eligible, skipped };
  return { disk: best.slug, why: 'most-room', room: best.room, eligible, skipped };
}

/**
 * What is reserved on each disk (design 3.6): the bytes still to come of every unfinished torrent saved on it (`diskOf`
 * its save path), and the estimate of each title homed on it in the last `RESERVE_MS` that has nothing in its engine's
 * queue yet (once grabbed, its torrent's own bytes take over). `queued` null: the queues were not read, every recent
 * home counts (more, never less).
 */
export function reservedOf(
  torrents: { save_path?: string; amount_left?: number; progress?: number }[],
  diskOf: (savePath: string) => string | null,
  homes: { at: number; slug: string; kind: 'movie' | 'tv'; engineId?: number; origin?: Origin }[],
  queued: { movie: Set<number>; tv: Set<number> } | null,
  now: number,
): Map<string, number> {
  const out = new Map<string, number>();
  const add = (slug: string, n: number) => out.set(slug, (out.get(slug) ?? 0) + n);
  for (const t of torrents) {
    if ((t.progress ?? 0) >= 1) continue;
    const d = diskOf(t.save_path ?? '');
    if (d) add(d, Math.max(0, t.amount_left ?? 0));
  }
  for (const h of homes) {
    // A re-pointed wanted title is no new download on its way: it reserves nothing (hundreds of them would fill every
    // disk's tally for six hours, and his adds would find no room).
    if (h.origin === 're-point' || now - h.at >= RESERVE_MS) continue;
    if (queued && h.engineId != null && queued[h.kind].has(h.engineId)) continue;
    add(h.slug, ESTIMATE_B[h.kind]);
  }
  return out;
}

/** The record of stage (b)'s choices (`placement.log`, last 500; the report says the last 50), for the tally, State now and the report; survives a restart. */
export const PLACE_LOG_KEY = 'placement.log';
export type PlaceLogEntry = { id?: string; at: number; kind: 'movie' | 'tv'; origin: Origin; disk: string | null; why: PlaceOut['why']; room: number | null; reserved: number | null; engineId?: number };

/**
 * The log kept at `PLACE_LOG_CAP` entries; over it, the oldest re-point entries go first (the one-time re-point homes
 * hundreds of wanted titles in a day, and would otherwise push out the new titles stage (c)'s gate counts).
 */
export const PLACE_LOG_CAP = 500;
export function capPlaceLog<T extends { origin?: string }>(log: T[], cap = PLACE_LOG_CAP): T[] {
  let over = log.length - cap;
  if (over <= 0) return log;
  const out = log.filter((e) => !(over > 0 && e.origin === 're-point' && over-- > 0));
  return out.slice(-cap);
}

/** The report's line of one choice: "<time> <kind> → <label> (<why>), room …, reserved …" (disks by their labels, L6). */
export function placeLogLine(e: PlaceLogEntry, label: (slug: string) => string): string {
  const gb = (n: number | null) => (n == null ? '?' : `${Math.round(n / GB)} GB`);
  return `${new Date(e.at).toISOString().slice(0, 16)}Z ${e.kind === 'movie' ? 'film' : 'show'} → ${e.disk ? label(e.disk) : 'none'} (${e.why}, ${e.origin}), room ${gb(e.room)}, reserved ${gb(e.reserved)}`;
}
