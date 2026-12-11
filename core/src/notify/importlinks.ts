/**
 * Imports read as linked or copied (docs 6.24; the disk placement plan's M2, design 11 "Imports").
 *
 * Measuring only. For each import the engines made (the history poller, notify/imports.ts), Core looks at the library
 * file and at the download it came from with `stat`: the same file (same device and inode) with 2 links or more is a
 * hard link (no byte copied, no second copy of the space); anything else is a copy, with its size and its cause by name.
 * The engines say a failed link only in their debug log, so this is the one proof. Before anything changes, it tells
 * whether Main itself links today (if it does not, the placement work stops there and the lead decides).
 *
 * A download no longer there (removed, moved) is "not known", never "linked". `stat` reads no file's data, but on a
 * sleeping disk it waits for it: it is asynchronous (never blocks Core) and has a limit.
 */
import fs from 'node:fs';
import type { Db } from '../db.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { ImportEvent } from './imports.ts';
import { diskLabel, diskOfFile, type Roots } from '../system/playstarts.ts';
import { LIBRARY } from '../stack/layout.ts';
import { DAY_MS } from '../system/stageclock.ts';
import type { ViewingState } from '../system/viewing.ts';

export const STAT_LIMIT_MS = 30_000;
/** The causes of a copy that are expected today, by name (P3 of the plan: the rest come with the stages that make them). */
export const CAUSE = { downloadsOff: "downloads off on the title's disk", coreOwn: "Core's own", grabbedBefore: 'downloaded before this disk took downloads', unnamed: 'unnamed' } as const;

type StatLike = { dev: bigint; ino: bigint; nlink: bigint; size: bigint };
export type LinkRead = { result: 'linked' | 'copied' | 'unknown'; bytes: number | null; why: string | null };

async function statOf(p: string, stat: (p: string) => Promise<StatLike>): Promise<StatLike | null> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([stat(p), new Promise<null>((r) => (timer = setTimeout(() => r(null), STAT_LIMIT_MS)))])
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

/** Linked, copied, or not known, from `stat` of both files. */
export async function readLink(library: string, download: string | null, stat: (p: string) => Promise<StatLike> = (p) => fs.promises.stat(p, { bigint: true })): Promise<LinkRead> {
  if (!download) return { result: 'unknown', bytes: null, why: 'no download path in the history' };
  const lib = await statOf(library, stat);
  if (!lib) return { result: 'unknown', bytes: null, why: 'library file not found' };
  const src = await statOf(download, stat);
  if (!src) return { result: 'unknown', bytes: null, why: 'download gone' };
  if (lib.dev === src.dev && lib.ino === src.ino && lib.nlink >= 2n) return { result: 'linked', bytes: null, why: null };
  return { result: 'copied', bytes: Number(lib.size), why: null };
}

/**
 * The named cause of a copy, from what is known now. A library file on another disk than its download is "downloads off
 * on the title's disk" while that disk takes no download with its clients open (`takesDownloads`: every disk but Main
 * until stage (b)); once it does, its imports should be links, and a copy there has no known cause (`!!`).
 */
export function copyCause(libDisk: string, srcDisk: string | null, download: string, roots: Roots, takesDownloads: (disk: string) => boolean = () => false): string {
  // Core's own season and show packs land in Main's `.downloads/packs` and are imported by Core.
  if (roots.main && download.startsWith(`${roots.main.replace(/\/+$/, '')}/${LIBRARY.downloads}/packs/`)) return CAUSE.coreOwn;
  if (srcDisk !== libDisk && libDisk !== 'main' && libDisk !== 'other' && !takesDownloads(libDisk)) return CAUSE.downloadsOff;
  return CAUSE.unnamed;
}

export type ImportRow = { at: number; kind: string; lib_disk: string | null; src_disk: string | null; result: string; bytes: number | null; cause: string | null; viewing: number; why: string | null };
export type ImportsNow = { rows: ImportRow[]; roots: Roots };

export class ImportLinks {
  constructor(
    private d: {
      db: Db;
      state: Pick<StateStore, 'get'>;
      roots: () => Roots;
      now?: () => number;
      stat?: (p: string) => Promise<StatLike>;
      log: (m: string) => void;
      takesDownloads?: (disk: string) => boolean;
      /** When a disk began to take downloads (its stage (b) or (c) turn-on done), or null (placementstage.ts). */
      tookDownloadsAt?: (disk: string) => number | null;
      /** When the engine grabbed a download (its history), or null when it cannot tell. */
      grabbedAt?: (kind: ImportEvent['kind'], downloadId: string) => Promise<number | null>;
    },
  ) {}

  /**
   * A download grabbed before its title's disk took downloads was saved on Main (or the disk of its time) and can only
   * be copied over, however late it lands: stage (b) opened a disk a few seconds after the old "Automatic" homed films
   * on it. False also when not known (no grab in the history, the engine did not answer): the copy then stays unnamed.
   */
  private async grabbedBefore(e: ImportEvent, libDisk: string): Promise<boolean> {
    const id = e.files?.downloadId;
    if (!id || !this.d.grabbedAt || !this.d.tookDownloadsAt) return false;
    let timer: NodeJS.Timeout | undefined;
    const at = await Promise.race([this.d.grabbedAt(e.kind, id), new Promise<null>((r) => (timer = setTimeout(() => r(null), STAT_LIMIT_MS)))])
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    // Read after the wait (rule 3): when the disk took downloads, as stored now.
    const took = this.d.tookDownloadsAt(libDisk);
    return at != null && took != null && at < took;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** Reads and stores each import's link (one at a time). */
  async record(events: ImportEvent[]): Promise<void> {
    for (const e of events) {
      if (!e.files) continue;
      const roots = this.d.roots();
      const r = await readLink(e.files.library, e.files.download, this.d.stat);
      const libDisk = diskOfFile(e.files.library, roots);
      const srcDisk = e.files.download ? diskOfFile(e.files.download, roots) : null;
      let cause = r.result === 'copied' ? copyCause(libDisk, srcDisk, e.files.download!, roots, this.d.takesDownloads) : null;
      if (cause === CAUSE.unnamed && srcDisk !== libDisk && (await this.grabbedBefore(e, libDisk))) cause = CAUSE.grabbedBefore;
      // Read after the waits (rule 3): the time and the viewing of now.
      const t = this.now();
      const v = this.d.state.get<ViewingState>('viewing.state')?.read;
      const viewing = !!v && (v.seen === 'playing' || v.seen === 'paused') && t - v.at <= 2 * 60_000;
      this.d.db
        .prepare('INSERT INTO import_links (at, kind, lib_disk, src_disk, result, bytes, cause, viewing, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(t, e.kind, libDisk, srcDisk, r.result, r.bytes, cause, viewing ? 1 : 0, r.why);
      if (cause === CAUSE.unnamed) this.d.log(`Imports: a ${e.kind === 'tv' ? 'episode' : 'film'} was copied, not linked (${diskLabel(srcDisk, roots)} → ${diskLabel(libDisk, roots)}), with no known cause`);
    }
  }

  summary(now = this.now()): ImportsNow {
    return { rows: this.rowsSince(now - 7 * DAY_MS), roots: this.d.roots() };
  }

  /** Every import since a time (stage (c)'s gate counts from when a disk turned on, which can be more than 7 days ago). */
  rowsSince(at: number): ImportRow[] {
    return (this.d.db.prepare('SELECT at, kind, lib_disk, src_disk, result, bytes, cause, viewing, why FROM import_links WHERE at >= ? ORDER BY at, id').all(at) as ImportRow[]).map((r) => this.readCause(r));
  }

  /**
   * A row's cause as read now. An unnamed copy across disks imported in the disk's first day of downloads and before
   * any import onto it linked (since it took downloads) can only be of a grab older than that: a grab after it is
   * saved on the disk itself and links. Read so, not rewritten, it covers rows stored before the grab time was asked
   * (Nov 27: a copy at 19:21 onto the disk opened at 16:41). A copy after the first link, or a day later, stays unnamed.
   */
  private readCause(r: ImportRow): ImportRow {
    if (r.result !== 'copied' || r.cause !== CAUSE.unnamed || !r.lib_disk || r.src_disk === r.lib_disk || !this.d.tookDownloadsAt) return r;
    const took = this.d.tookDownloadsAt(r.lib_disk);
    if (took == null || r.at < took || r.at >= took + DAY_MS) return r;
    const linkedBefore = this.d.db.prepare("SELECT 1 FROM import_links WHERE lib_disk = ? AND result = 'linked' AND at >= ? AND at < ? LIMIT 1").get(r.lib_disk, took, r.at);
    return linkedBefore ? r : { ...r, cause: CAUSE.grabbedBefore };
  }
}

/** The instance while Core runs (null in tests). */
export const importLinks: { instance: ImportLinks | null } = { instance: null };

const gb = (b: number) => `${(b / 1e9).toFixed(1)} GB`;

/** State now's line "Imports" (7 days). Not running: no line. */
export function importsLine(p: ImportsNow | undefined): { machine: string; state: string; detail?: string; broken: string[] } | null {
  if (!p) return null;
  const linked = p.rows.filter((r) => r.result === 'linked');
  const copied = p.rows.filter((r) => r.result === 'copied');
  const unknown = p.rows.filter((r) => r.result === 'unknown');
  const byCause = new Map<string, number>();
  for (const r of copied) byCause.set(r.cause ?? CAUSE.unnamed, (byCause.get(r.cause ?? CAUSE.unnamed) ?? 0) + 1);
  const disks = [...new Set(p.rows.map((r) => r.lib_disk))].map((d) => {
    const rs = p.rows.filter((r) => r.lib_disk === d);
    return `${diskLabel(d, p.roots)}: linked ${rs.filter((r) => r.result === 'linked').length}, copied ${rs.filter((r) => r.result === 'copied').length}`;
  });
  const broken: string[] = [];
  const unnamedAcross = copied.filter((r) => r.cause === CAUSE.unnamed && r.src_disk !== r.lib_disk).length;
  if (unnamedAcross) broken.push(`${unnamedAcross} import(s) copied across disks with no known cause`);
  // On one disk an engine links (HFS+ and APFS have hard links): a copy there is a fact the lead must see first.
  const sameDisk = copied.filter((r) => r.cause === CAUSE.unnamed && r.src_disk === r.lib_disk).length;
  if (sameDisk) broken.push(`${sameDisk} import(s) copied on one disk, where the engines should link`);
  return {
    machine: 'Imports',
    state: p.rows.length ? `7 d: linked ${linked.length}, copied ${copied.length}${unknown.length ? `, not known ${unknown.length}` : ''}` : '7 d: no import',
    detail:
      [
        disks.join('; '),
        copied.length ? `copies by cause: ${[...byCause].map(([c, n]) => `${c} ${n}`).join(', ')}; ${gb(copied.reduce((n, r) => n + (r.bytes ?? 0), 0))} copied${copied.some((r) => r.viewing) ? `, ${copied.filter((r) => r.viewing).length} during a viewing` : ''}` : '',
      ]
        .filter(Boolean)
        .join('; ') || undefined,
    broken,
  };
}

/** The report's section "Imports": one line per import of the last 7 days (the last 50). */
export function importsSection(p: ImportsNow | undefined): string {
  if (!p) return '(not running)';
  if (!p.rows.length) return 'no import in 7 days';
  return p.rows
    .slice(-50)
    .map((r) => {
      const what = r.result === 'linked' ? 'linked (inode equal, links 2 or more)' : r.result === 'copied' ? `copied ${gb(r.bytes ?? 0)} (${r.cause ?? CAUSE.unnamed})` : `not known (${r.why ?? '?'})`;
      return `Import: ${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')} ${r.kind === 'tv' ? 'episode' : 'film'} ${diskLabel(r.lib_disk, p.roots)} ← ${diskLabel(r.src_disk, p.roots)}: ${what}, during a viewing: ${r.viewing ? 'yes' : 'no'}`;
    })
    .join('\n');
}
