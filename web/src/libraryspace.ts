/**
 * The Home card under the health card: how much of the library's room is taken and how much is free, for the whole
 * library and for each disk (the owner, 1 December 2026). Plain figures from GET /api/library-disks; a disk that is
 * not connected is shown as such and left out of the whole (its figures are not known now).
 */
export interface SpaceDisk {
  slug: string;
  name: string;
  main: boolean;
  mounted: boolean;
  sizeBytes: number;
  freeBytes: number;
}
export interface SpaceRow {
  slug: string;
  name: string;
  main: boolean;
  connected: boolean;
  usedBytes: number;
  freeBytes: number;
  sizeBytes: number;
  /** 0..1 of the disk that is taken. */
  usedShare: number;
  /** ok under 85 %, tight from 85 %, full from 95 % (the bar's colour). */
  level: 'ok' | 'tight' | 'full';
}

const levelOf = (share: number): SpaceRow['level'] => (share >= 0.95 ? 'full' : share >= 0.85 ? 'tight' : 'ok');

/** One row per disk (the main one first, then by name), and the whole of the connected ones; null with no disk known. */
export function librarySpace(disks: SpaceDisk[] | undefined | null): { total: SpaceRow; rows: SpaceRow[] } | null {
  const known = (disks ?? []).filter((d) => d && typeof d.sizeBytes === 'number');
  if (!known.length) return null;
  const rows = known
    .map((d): SpaceRow => {
      const connected = d.mounted && d.sizeBytes > 0;
      const free = connected ? Math.max(0, Math.min(d.freeBytes, d.sizeBytes)) : 0;
      const used = connected ? d.sizeBytes - free : 0;
      const share = connected ? used / d.sizeBytes : 0;
      return { slug: d.slug, name: d.name, main: d.main, connected, usedBytes: used, freeBytes: free, sizeBytes: connected ? d.sizeBytes : 0, usedShare: share, level: levelOf(share) };
    })
    .sort((a, b) => (a.main === b.main ? a.name.localeCompare(b.name) : a.main ? -1 : 1));
  const on = rows.filter((r) => r.connected);
  const size = on.reduce((s, r) => s + r.sizeBytes, 0);
  const used = on.reduce((s, r) => s + r.usedBytes, 0);
  const share = size > 0 ? used / size : 0;
  const total: SpaceRow = { slug: '*', name: '', main: false, connected: on.length > 0, usedBytes: used, freeBytes: size - used, sizeBytes: size, usedShare: share, level: levelOf(share) };
  return { total, rows };
}

/** Bytes in plain words: TB with one decimal from 1 TB, else GB. */
export const spaceSize = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${Math.round(b / 1e9)} GB`);
