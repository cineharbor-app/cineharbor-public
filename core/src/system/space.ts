import fs from 'node:fs';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { volumeMounted } from './disks.ts';

export const WARN_BELOW = 1024 ** 4; // 1 TB
export const STOP_BELOW = 200 * 1024 ** 3; // 200 GB

export function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/**
 * Free space for the "Disk space" card: the main disk's figure (downloads land there), and each other library disk
 * that is connected now, by its name. Cheap: one `statfs` per disk, by its library folder, asked only after the disk
 * is known to be mounted (the path of a disk that is away is a folder on the Mac's own disk, and its free space
 * would be the Mac's). A disk that is away or was not read is left out; a read of the others that fails leaves
 * `others` out altogether and never throws.
 */
export function librarySpace(
  st: { libraryRoot?: string | null; libraryDisks?: { name: string; root: string }[] },
  mounted: (p: string) => boolean = volumeMounted,
  free: (p: string) => number | null = freeBytes,
): { free: number | null; others?: { name: string; free: number }[] } {
  // The main disk too is measured only while it is connected (away, its path is a folder on the Mac's own disk).
  let main: number | null = null;
  try {
    main = st.libraryRoot && mounted(st.libraryRoot) ? free(st.libraryRoot) : null;
  } catch {
    main = null;
  }
  try {
    const others: { name: string; free: number }[] = [];
    const list = st.libraryDisks ?? [];
    // Settings that are not what they should be are a failed read, not a disk named "undefined".
    if (!Array.isArray(list)) throw new Error('not a list');
    for (const d of list) {
      if (typeof d?.root !== 'string' || typeof d.name !== 'string') throw new Error('not a disk');
      if (!mounted(d.root)) continue;
      const f = free(d.root);
      if (f != null) others.push({ name: d.name, free: f });
    }
    return { free: main, others };
  } catch {
    return { free: main };
  }
}

/** Stage (b): whether some disk that takes downloads has room for a new title now; null before stage (b). Set by server.ts. */
let stageBRoom: () => boolean | null = () => null;
export const setStageBRoom = (fn: () => boolean | null) => void (stageBRoom = fn);

/** The other library disk new items go to, or null when they go to the main disk. */
function newItemsDisk(settings: SettingsStore) {
  const st = settings.get();
  const slug = st.newItemsDisk ?? 'main';
  return slug === 'main' ? null : (st.libraryDisks ?? []).find((d) => d.slug === slug) ?? null;
}

/**
 * Room kept free on the disk new items go to, when it is not the main one: 200 GB, but no more than a
 * tenth of a smaller disk (a 1 TB SSD would otherwise count as full at 80%). Twice that is the warning.
 */
function stopBelowOn(root: string): number {
  try {
    const s = fs.statfsSync(root);
    const size = s.blocks * s.bsize;
    return size > 0 ? Math.min(STOP_BELOW, size / 10) : STOP_BELOW;
  } catch {
    return STOP_BELOW;
  }
}

/** Free space on the disk new items go to (not the main one); null when they go to the main disk or it is not there. */
function newItemsSpace(settings: SettingsStore) {
  const d = newItemsDisk(settings);
  // A disk that is not connected is an empty folder on the Mac's own disk: its free space says nothing.
  if (!d || !volumeMounted(d.root)) return null;
  const free = freeBytes(d.root);
  return free == null ? null : { slug: d.slug, name: d.name, free, stopBelow: stopBelowOn(d.root) };
}

/**
 * True when automatic downloads should pause (manual downloads still work): the main disk is low (the
 * downloads land there), or the disk new items are put on is (they could not be put in the library).
 */
export function lowSpace(settings: SettingsStore): boolean {
  // Stage (b) (docs 6.25): automatic additions pause only when no disk that takes downloads has room for a title
  // (`placeFor` says no-room); the main disk full is no reason while another has room.
  const b = stageBRoom();
  if (b !== null) return !b;
  const root = settings.get().libraryRoot;
  const free = root ? freeBytes(root) : null;
  if (free != null && free < STOP_BELOW) return true;
  const other = newItemsSpace(settings);
  return other != null && other.free < other.stopBelow;
}

export interface DiskSample { at: number; free: number }
const SAMPLES = 'disk.samples';

/** Remembers free space at most once an hour, for the last 30 days. */
export function recordDiskSample(state: StateStore, free: number, now = Date.now()) {
  const list = state.get<DiskSample[]>(SAMPLES) ?? [];
  const last = list[list.length - 1];
  if (last && now - last.at < 55 * 60_000) return;
  state.set(SAMPLES, [...list.filter((x) => now - x.at < 30 * 86_400_000), { at: now, free }]);
}

/**
 * How fast the library grows: bytes per day over the last 7 days (at least ~1 day of data), and how
 * many days the free space lasts at that pace. Null until there is enough data. A disk that got
 * emptier (files deleted) gives a negative growth and no "days left".
 */
export function diskGrowth(samples: DiskSample[], now = Date.now()): { perDay: number; spanDays: number; daysLeft: number | null } | null {
  const recent = samples.filter((x) => now - x.at <= 7 * 86_400_000);
  if (recent.length < 2) return null;
  const first = recent[0];
  const last = recent[recent.length - 1];
  const spanDays = (last.at - first.at) / 86_400_000;
  if (spanDays < 0.8) return null;
  const perDay = (first.free - last.free) / spanDays;
  return { perDay, spanDays, daysLeft: perDay > 0 ? Math.max(0, (last.free - STOP_BELOW) / perDay) : null };
}

export const diskSamples = (state: StateStore) => state.get<DiskSample[]>(SAMPLES) ?? [];

/**
 * Checks every 30 minutes; warns at most once a day while the main disk is below 1 TB, and (on its own)
 * while the other disk new items go to is below twice the room it keeps free.
 */
export function startSpaceMonitor(
  settings: SettingsStore,
  state: StateStore,
  onLow: (free: number, disk?: { name: string; stopBelow: number }) => void,
  intervalMs = 30 * 60_000,
) {
  const checkNewItemsDisk = () => {
    const other = newItemsSpace(settings);
    if (!other || other.free >= Math.min(WARN_BELOW, 2 * other.stopBelow)) return;
    const key = `space.warned.${other.slug}.${new Date().toISOString().slice(0, 10)}`;
    if (state.get(key)) return;
    state.set(key, true);
    onLow(other.free, { name: other.name, stopBelow: other.stopBelow });
  };
  const check = () => {
    checkNewItemsDisk();
    const root = settings.get().libraryRoot;
    if (!root) return;
    const free = freeBytes(root);
    if (free != null && fs.existsSync(root)) recordDiskSample(state, free);
    if (free == null || free >= WARN_BELOW) return;
    const key = `space.warned.${new Date().toISOString().slice(0, 10)}`;
    if (state.get(key)) return;
    state.set(key, true);
    onLow(free);
  };
  const first = setTimeout(check, 60_000);
  const id = setInterval(check, intervalMs);
  return () => {
    clearTimeout(first);
    clearInterval(id);
  };
}
