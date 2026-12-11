/**
 * Disk health, step 1, the log half: every five minutes Core reads the Mac's new kernel lines about storage, chosen by
 * the sender that wrote them (and, for the two certain signs, by their own words whatever the sender), turns each line
 * into a kind, ties it to the disk that had that device, volume name, USB place or product at that moment, and stores
 * kinds and numbers. Never a raw line, never a name: a line that fits no row is kept only as its masked shape.
 *
 * It reads the Mac's own log store (on the Mac's own disk and in memory): nothing here reads, lists, stats or writes
 * anything on a library disk, and it sends no command to any disk. It runs only on a Mac, never while somebody watches,
 * under `taskpolicy -b`, through the seam's `MacLane` (a whole-millisecond limit, a kill that is waited for, no shell).
 *
 * The two certain signs (a media error, the file system's own damage line) are judged and told by `disksigns.ts`.
 * docs/STATE-MACHINES.md 6.20.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { inTransaction, type Db } from '../db.ts';
import {
  LOG_CURSOR_KEY,
  COUNTERS_KEY,
  MacLane,
  attachAt,
  attachAtLocation,
  attachById,
  attachChangedSince,
  attachNamed,
  attachWithProduct,
  diskFactsReader,
  heldByViewing,
  key16,
  maskSaid,
  noteRun,
  openAttach,
  outcomeOf,
  watchingNow,
  type DiskFacts,
  type DiskRole,
  type MacAnswer,
  type MacRunOptions,
} from './diskwatchseam.ts';
import { judgeSigns, sendOwed, signItems, signsSection, type JudgeMemory, type SignTell, type TellOutcome } from './disksigns.ts';
import type { HealthItem } from './health.ts';

// ---------------------------------------------------------------------------------------------------
// The command.

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A stretch never reaches the last two minutes, and every stretch reads the two minutes before it again: nobody has
 * measured how late a kernel line can become readable in the log. */
export const MARGIN_MS = 2 * MIN;
export const SPAN_MS = 30 * MIN;
export const MIN_SPAN_MS = MIN;
export const LIMIT_MS = 20_000;
export const LIMIT_LONG_MS = 60_000;
export const OLD_LIMIT_MS = 30_000;
export const TAIL_MAX = 5_000;
export const SHAPES_MAX = 500;
/** More event rows than this in one day: the rest of that day folds by the hour (a storm cannot fill the table). */
export const DAY_ROWS_MAX = 2_000;

/**
 * The predicate, letter for letter as the spec gives it. By sender (the kernel extension that wrote the line; that
 * `IOLog` names the calling kext as sender is read from Apple's `IOLib.cpp`), and the two certain signs by their own
 * words whatever the sender (`sender ==` has never run on this Mac yet).
 */
export const PREDICATE_HEAD =
  'process == "kernel" AND (sender == "IOStorageFamily" OR sender == "IOSCSIArchitectureModelFamily" OR sender == "IOSCSIBlockCommandsDevice" OR sender == "IOUSBMassStorageDriver" OR (sender == "IOUSBHostFamily" AND (eventMessage CONTAINS "terminateDevice" OR eventMessage CONTAINS "cableChangeOccurred")) OR (sender == "HFS" AND NOT eventMessage BEGINSWITH "hfs_mount:") OR eventMessage CONTAINS ": media error." OR eventMessage CONTAINS "hfs_mark_inconsistent: "';

/** The predicate of one poll: the fixed part, and the `apfs` lines of the watched APFS disks only (never the Mac's own). */
export function logPredicate(apfsDisks: string[]): string {
  const devs = [...new Set(apfsDisks.filter((d) => /^disk\d+$/.test(d)))];
  const apfs = devs.length ? ` OR (sender == "apfs" AND (${devs.map((d) => `eventMessage CONTAINS "${d}"`).join(' OR ')}))` : '';
  return `${PREDICATE_HEAD}${apfs})`;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** The Mac's local wall time, as the `log` manual names the form ('YYYY-MM-DD HH:MM:SS'; no zone: section 10, choice 6). */
export function localStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** The arguments of `log` (started as `taskpolicy -b log …` by the lane). Always with `--end`: never "until now". */
export function logArgv(fromMs: number, toMs: number, apfsDisks: string[] = []): string[] {
  return ['show', '--start', localStamp(fromMs), '--end', localStamp(toMs), '--style', 'compact', '--predicate', logPredicate(apfsDisks)];
}

/** Whether the Mac's clock changes (summer time) within three hours of the stretch: its local hour repeats or is skipped. */
export function clockChangeNear(fromMs: number, toMs: number): boolean {
  const off = (t: number) => new Date(t).getTimezoneOffset();
  return off(fromMs - 3 * HOUR) !== off(toMs + 3 * HOUR) || off(fromMs) !== off(toMs);
}

/** The old search of the report's section, unchanged (count only now): the one way to see a sender the new predicate lacks. */
export const OLD_PREDICATE =
  'process == "kernel" AND (eventMessage CONTAINS[c] "I/O error" OR eventMessage CONTAINS[c] "disk" AND (eventMessage CONTAINS[c] "error" OR eventMessage CONTAINS[c] "timeout" OR eventMessage CONTAINS[c] "reset" OR eventMessage CONTAINS[c] "abort") OR eventMessage CONTAINS[c] "exfat" OR eventMessage CONTAINS[c] "USB" AND eventMessage CONTAINS[c] "reset")';
export const oldArgv = (): string[] => ['show', '--last', '2h', '--style', 'compact', '--predicate', OLD_PREDICATE];

// ---------------------------------------------------------------------------------------------------
// Reading `--style compact`.

export interface LogLine {
  at: number;
  /** First 16 hex digits of the SHA-256 of the whole raw line: the key of the tail (a line read twice is one line). */
  key: string;
  type: string;
  process: string;
  /** The sender in brackets; '?' when the line had none. */
  sender: string;
  words: string;
}
export interface Parsed {
  lines: LogLine[];
  /** Lines before the first record (the tool's header). */
  header: number;
  /** Lines stamped outside the stretch by more than 2 s (not a clock change). */
  outside: number;
}

const RECORD = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3}) (\S{1,2}) +(\S+?)\[(\d+):([0-9a-f]+)\] (?:\(([^)]*)\) )?(.*)$/;
const lineKey = (raw: string) => createHash('sha256').update(raw).digest('hex').slice(0, 16);

/**
 * The records of a compact answer. The stamp is local wall time; one an hour outside the stretch (the clock changed)
 * is moved into it; any other more than 2 s outside is kept and counted. A line that is no record carries on the one
 * before (2,000 letters at most), or, before the first, is a header line.
 */
export function parseCompact(text: string, fromMs = -Infinity, toMs = Infinity): Parsed {
  const out: Parsed = { lines: [], header: 0, outside: 0 };
  type Open = { at: number; raw: string; type: string; process: string; sender: string; words: string };
  let cur: Open | null = null;
  const close = () => {
    if (!cur) return;
    out.lines.push({ at: cur.at, key: lineKey(cur.raw), type: cur.type, process: cur.process, sender: cur.sender, words: cur.words.replace(/\s+$/, '') });
    cur = null;
  };
  const inside = (t: number) => t >= fromMs - 2_000 && t <= toMs + 2_000;
  for (const line of text.split('\n')) {
    const m = RECORD.exec(line);
    if (!m) {
      if (cur) {
        const c: Open = cur;
        if (c.raw.length < 2_000) {
          c.raw = `${c.raw}\n${line}`.slice(0, 2_000);
          c.words = `${c.words}\n${line}`.slice(0, 2_000);
        }
      } else if (line.trim()) out.header++;
      continue;
    }
    close();
    let at = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime();
    if (!inside(at)) {
      if (inside(at + HOUR)) at += HOUR;
      else if (inside(at - HOUR)) at -= HOUR;
      else out.outside++;
    }
    cur = { at, raw: line, type: m[8], process: m[9], sender: m[12] ?? '?', words: m[13] };
  }
  close();
  return out;
}

// ---------------------------------------------------------------------------------------------------
// From a line to a kind.

export interface Classified {
  kind: string;
  bsd?: string;
  /** Used only to find the disk (as `key16`), then thrown away. */
  volName?: string;
  product?: string;
  location?: number;
  detail: Record<string, unknown>;
  /** The fold key's fourth part: what tells two rows of one kind apart (numbers and fixed words only). */
  detailKey: string;
  /** Kept as its masked shape too. */
  shape?: boolean;
}

/** A sender's name when it reads like one, else 'other' (a sender is printed, a strange one is not). */
export const senderName = (s: string) => (/^[A-Za-z0-9_.]{2,40}$/.test(s) ? s : 'other');

const DEV = 'disk\\d+(?:s\\d+)*';
// IOStorageFamily's own line, `IOLog("%s: %s.\n", <device>, <words>)` (IOMediaBSDClient.cpp); the words are the kernel's
// table of return codes (IOService.cpp, stringFromReturn), so they are safe to store.
const STORAGE_LINE = new RegExp(`^(${DEV}): (.+)\\.$`);
const MEDIA = new RegExp(`^(${DEV}): media error\\.$`);
const STORAGE_WORDS: Record<string, string> = {
  'I/O error': 'io-error',
  'device error': 'io-error',
  'data underrun': 'io-error',
  'data overrun': 'io-error',
  'I/O timeout': 'bus',
  'device is not responding': 'bus',
  'operation was aborted': 'bus',
  'media is not present': 'drop',
  'device is offline': 'drop',
  'no such device': 'drop',
  'device/channel is not attached': 'drop',
  'device is without power': 'drop',
  'device is not ready': 'wake',
  // Nov 27: lines of this one among hundreds of SCSI "not ready" lines (sense 02, 04, 01) of a hard disk spinning up,
  // with nothing plugged in. A note with its device, never "a kind not read before"; the report says which disk.
  'device is not readable': 'not-readable',
};
// hfs_vfsops.c, hfs_mark_inconsistent.
const HFS_RUNTIME = /^hfs_mark_inconsistent: Runtime corruption detected on (.+), fsck will be forced on next mount\.$/;
const HFS_ROLLBACK = /^hfs_mark_inconsistent: Failed to roll back; volume `(.+)' might be inconsistent; fsck will be forced on next mount\.$/;
const HFS_INCOMPLETE = /^hfs_mark_inconsistent: Failed to complete operation; volume `(.+)' might be inconsistent; fsck will be forced on next mount\.$/;
const HFS_FSCK = /^hfs_mark_inconsistent: fsck requested for `(.+)'; fsck will be forced on next mount\.$/;
const JNL = /^jnl: (disk\d+s\d+): /;
const HFS_UNMOUNT = /^hfs: unmount initiated on (.+) on device (.+)$/;
const HFS_MOUNTED = /^hfs: mounted (.+) on device (.+)$/;
const SCSI_SENDERS = new Set(['IOSCSIArchitectureModelFamily', 'IOSCSIBlockCommandsDevice']);
const SCSI = /^\[(.+?)\]:? /;
const USB_SENDERS = new Set(['IOUSBHostFamily', 'IOUSBMassStorageDriver']);
/** A device name as a whole token: `disk7` is not `disk70`. */
const DEV_TOKEN = /(?<![A-Za-z0-9])(disk\d+(?:s\d+)*)(?![A-Za-z0-9])/;

const devOf = (s: string): string | undefined => /^(?:\/dev\/)?(disk\d+(?:s\d+)*)$/.exec(s.trim())?.[1];

/** Pure. The rows marked "any" in the spec are tried first, whatever the sender. */
export function classify(sender: string, words: string): Classified {
  const s = senderName(sender);
  let m = MEDIA.exec(words);
  if (m) return { kind: 'media', bsd: m[1], detail: { s }, detailKey: '' };
  if ((m = HFS_RUNTIME.exec(words))) return { kind: 'fs-damage', volName: m[1], detail: { why: 'runtime', s }, detailKey: 'runtime' };
  if ((m = HFS_ROLLBACK.exec(words))) return { kind: 'fs-damage', volName: m[1], detail: { why: 'rollback', s }, detailKey: 'rollback' };
  if ((m = HFS_INCOMPLETE.exec(words))) return { kind: 'fs-damage', volName: m[1], detail: { why: 'incomplete', s }, detailKey: 'incomplete' };
  if ((m = HFS_FSCK.exec(words))) return { kind: 'fsck-asked', volName: m[1], detail: {}, detailKey: '' };
  if (sender === 'IOStorageFamily' && (m = STORAGE_LINE.exec(words))) {
    const w = m[2];
    const kind = STORAGE_WORDS[w] ?? 'storage-other';
    if (kind === 'drop') return { kind, bsd: m[1], detail: { how: 'words' }, detailKey: 'words' };
    if (kind === 'wake') return { kind, bsd: m[1], detail: {}, detailKey: 'words' };
    // The device is kept (a number the Mac gives, never a name): the report names the disk, or says it is none of ours.
    if (kind === 'not-readable') return { kind, bsd: m[1], detail: { dev: m[1] }, detailKey: 'words' };
    return { kind, bsd: m[1], detail: { w: w.slice(0, 80) }, detailKey: w.slice(0, 80) };
  }
  if (sender === 'HFS') {
    if ((m = JNL.exec(words))) {
      if (/error writing the journal header|journal is invalid|do_jnl_io: strategy err/.test(words)) return { kind: 'journal', bsd: m[1], detail: {}, detailKey: '' };
      if (/replay_journal|journal replay done/.test(words)) return { kind: 'unclean-end', bsd: m[1], detail: {}, detailKey: '' };
    }
    const um = HFS_UNMOUNT.exec(words) ?? HFS_MOUNTED.exec(words);
    if (um) {
      const what = words.startsWith('hfs: unmount') ? 'unmount' : 'mounted';
      const dev = devOf(um[2]);
      return { kind: 'mount-note', ...(dev ? { bsd: dev } : { volName: um[1] }), detail: { what }, detailKey: what };
    }
  }
  if (SCSI_SENDERS.has(sender) && (m = SCSI.exec(words))) {
    const product = m[1];
    if (/Sense Data 0x02, 0x04, 0x01\b/.test(words) || /\[0xe00002d8\]/.test(words)) return { kind: 'wake', product, detail: { scsi: true }, detailKey: 'scsi' };
    const sense = /Sense Data (0x[0-9a-fA-F]+), (0x[0-9a-fA-F]+), (0x[0-9a-fA-F]+)/.exec(words);
    if (sense) {
      const k = [sense[1], sense[2], sense[3]].map((x) => x.toLowerCase());
      return { kind: 'scsi', product, detail: { sense: k }, detailKey: `sense ${k.join(',')}` };
    }
    const ret = /\[(0x[0-9a-fA-F]+)\]/.exec(words);
    if (ret) return { kind: 'scsi', product, detail: { ret: ret[1].toLowerCase() }, detailKey: `ret ${ret[1].toLowerCase()}` };
  }
  if (USB_SENDERS.has(sender)) {
    const what = /terminateDevice/.test(words) ? 'terminate' : /cableChangeOccurred/.test(words) ? 'cable' : /detected termination of interfaceNub/.test(words) ? 'nub' : 'other';
    const loc = /@([0-9a-fA-F]{8})\b/.exec(words);
    // The three read words all say that a USB device left the bus (unplugged, its cable, a forced eject of the disk
    // behind it): their kind is known, so they are not kept as unread shapes. On Nov 26 the line of a library disk
    // that left was marked in State now as "a kind not read before". Any other USB line keeps its masked shape.
    return { kind: 'usb-note', ...(loc ? { location: parseInt(loc[1], 16) } : {}), detail: { what }, detailKey: what, ...(what === 'other' ? { shape: true } : {}) };
  }
  if (sender === 'apfs') {
    const d = DEV_TOKEN.exec(words);
    // Not read yet: counted and shown as shapes (the tie decides whether it is one of the watched disks).
    if (d) return { kind: 'apfs-note', bsd: d[1], detail: {}, detailKey: '', shape: true };
  }
  return { kind: 'unread', detail: {}, detailKey: '', shape: true };
}

/**
 * Every word of the classifier's table and plain driver vocabulary: the only words a stored shape keeps. Any other
 * word becomes `w`, so no product, volume name or serial can reach the table.
 */
export const KERNEL_WORDS = new Set(
  (
    'media error i/o device data underrun overrun timeout not responding operation was aborted is present offline no such channel attached without power ready ' +
    'hfs_mark_inconsistent runtime corruption detected on fsck will be forced next mount failed to roll back volume might inconsistent complete requested for ' +
    'jnl write_journal_header writing the journal header invalid do_jnl_io strategy err replay_journal replay done close hfs unmount initiated mounted ' +
    'sense key command completed service response task status terminatedevice cablechangeoccurred detected termination of interfacenub ' +
    'failed reset abort retry port hub interface cable block read mount with not was in apfs usb scsi'
  ).split(/\s+/),
);

/** A line's masked shape (160 letters at most): names, products and serials never survive it. */
export function shapeOf(words: string): string {
  const masked = words.replace(/\[[^\]]*\]/g, '…').replace(/"[^"]*"/g, '…').replace(/`[^']*'/g, '…');
  let first = true;
  const out = masked.replace(/0x[0-9a-fA-F]+|disk\d+(?:s\d+)*\b|[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*|\d+/g, (t) => {
    const atStart = first;
    first = false;
    if (/^0x/.test(t)) return t;
    if (/^disk\d+(s\d+)*$/.test(t)) return t;
    if (/^\d+$/.test(t)) return t.length > 4 ? '#' : t;
    if (KERNEL_WORDS.has(t.toLowerCase())) return t;
    // A function name of Apple's code at the start of the message (`IOFoo::bar`, `do_this`).
    if (atStart && (t.includes('_') || t.includes('::'))) return t;
    if (t.includes('::')) return t.split('::').map((p) => (KERNEL_WORDS.has(p.toLowerCase()) ? p : 'w')).join('::');
    return 'w';
  });
  return out.replace(/\s+/g, ' ').trim().slice(0, 160);
}

// ---------------------------------------------------------------------------------------------------
// Stored records.

export interface LogCursor {
  readTo: number;
  tail: string[];
  tailFrom: number | null;
  span: number;
  failed: number;
  failedSince: number | null;
  /** The last try's outcome when it was not whole (for State now). */
  why?: string | null;
  nextAt: number | null;
  reachAt: number | null;
  shapesDropped: number;
  /** A 60-second stretch cut at the long limit: how many times in a row (twice is a gap). */
  smallCuts?: number;
  /**
   * Near a clock change only: the lines read in the last two hours and two minutes, by key and time. A stretch asked an
   * hour wider reads that hour again, and the two-minute tail does not reach it; this keeps a line read again one line.
   */
  band?: { key: string; at: number }[];
  reach?: { at: number; now10m: number | string; h24: number | string; h48: number | string; h96: number | string };
}

export interface EventRow {
  id: number;
  at: number;
  last_at: number;
  unit_id: number | null;
  attach_id: number | null;
  volume_id: string | null;
  kind: string;
  source: string;
  n: number;
  detail: string | null;
  counted: number | null;
  why_not: string | null;
  judged_at: number | null;
  fold: string;
}

/** The fold key's third part: the disk the line was tied to, or what could tie it later (never a name itself). */
export type TiePart = string;

/** One line, ready to be folded into `disk_events`. */
interface Fresh {
  at: number;
  kind: string;
  unit: number | null;
  attach: number | null;
  volume: string | null;
  detail: Record<string, unknown>;
  part: TiePart;
  detailKey: string;
}

/** Ties a classified line to the disk it names at its own moment (the seam's lookups only). */
export function tieLine(db: Db, c: Classified, at: number): { row: ReturnType<typeof attachAt>; part: TiePart } {
  if (c.bsd) {
    // A slice no disk's row lists ("not readable" may name one the counters never saw) is tied through its whole disk.
    const whole = c.kind === 'not-readable' ? /^(disk\d+)s\d+/.exec(c.bsd)?.[1] : undefined;
    const row = attachAt(db, c.bsd, at) ?? (whole ? attachAt(db, whole, at) : null);
    return { row, part: row ? `a${row.id}` : c.bsd };
  }
  if (c.volName) {
    const k = key16(c.volName);
    const row = attachNamed(db, k, at);
    return { row, part: row ? `a${row.id}` : `n:${k}` };
  }
  if (c.location !== undefined) {
    const row = attachAtLocation(db, c.location, at);
    return { row, part: row ? `a${row.id}` : `l:${c.location}` };
  }
  if (c.product) {
    const k = key16(c.product);
    const row = attachWithProduct(db, k, at);
    return { row, part: row ? `a${row.id}` : `p:${k}` };
  }
  return { row: null, part: '-' };
}

/** Folds one line into its row: one row per (kind, disk, minute), or per hour once the day has too many rows. */
function foldEvent(db: Db, f: Fresh, byHour: boolean): 'new' | 'folded' {
  const when = byHour ? `h${Math.floor(f.at / HOUR)}` : `${Math.floor(f.at / MIN)}`;
  const fold = `log|${f.kind}|${f.part}|${f.detailKey}|${when}`;
  // A row already judged takes no more lines: a late line of a judged minute is a row of its own, judged by itself.
  const up = db
    .prepare('UPDATE disk_events SET n = n + 1, at = min(at, ?), last_at = max(last_at, ?) WHERE fold = ? AND counted IS NULL')
    .run(f.at, f.at, fold);
  if (Number(up.changes) > 0) return 'folded';
  const exists = db.prepare('SELECT 1 FROM disk_events WHERE fold = ?').get(fold);
  const key = exists ? `${fold}|+${f.at}` : fold;
  db.prepare(
    `INSERT INTO disk_events (at, last_at, unit_id, attach_id, volume_id, kind, source, n, detail, fold) VALUES (?, ?, ?, ?, ?, ?, 'log', 1, ?, ?)
     ON CONFLICT(fold) DO UPDATE SET n = n + 1, last_at = max(last_at, excluded.last_at)`,
  ).run(f.at, f.at, f.unit, f.attach, f.volume, f.kind, JSON.stringify(f.detail), key);
  return 'new';
}

// ---------------------------------------------------------------------------------------------------
// The watch.

export interface DiskLogDeps {
  db: Db;
  state: { get<T>(key: string): T | null; set(key: string, value: unknown): void };
  roles: () => Map<string, DiskRole>;
  /** Telegram (`Notifier.onDiskSign`). */
  tell: (s: SignTell) => Promise<TellOutcome>;
  log: (m: string) => void;
  now?: () => number;
  /** For tests: what runs a program of a lane (default: the lane's own runner). */
  run?: (lane: 'log' | 'log-old', cmd: string, args: string[], o: MacRunOptions) => Promise<MacAnswer>;
  /** For tests: the facts reader (default: the seam's `diskFactsReader.ask`, set by the counters' half). */
  facts?: () => (() => Promise<DiskFacts | null>) | null;
}

/** What State now reads of the watch (from memory and Core's own tables). */
export interface DiskLogNow {
  now: number;
  startedAt: number;
  cursor: LogCursor | null;
  held: boolean;
  /** Minutes held by viewings since the last whole read (not counted against it). */
  heldMs: number;
  lastWholeAt: number | null;
  polls1h: number;
  ms1h: number;
  kinds24: Record<string, number>;
  otherUsb24: number;
  /** USB lines saying that a watched disk left the bus (`terminate`, `cable`, `nub`), in 24 hours. */
  leftBus24: number;
  shown: { label: string; sign: string }[];
  gaps24: number;
  newKinds: string[];
  waitingMin: number | null;
  countedNoLine: number;
  owedMin: number | null;
  signError: string | null;
  stuckMin: number | null;
  /** Its own tables could not be read just now. */
  tablesError?: string;
}

export class DiskLog {
  readonly lanes: Record<'log' | 'log-old', MacLane>;
  private running = false;
  private first = true;
  private firstHeldAt: number | null = null;
  private lastRunAt: number | null = null;
  private heldNow = false;
  private heldMs = 0;
  private heldMark: number | null = null;
  private prunedHour = -1;
  readonly startedAt: number;
  readonly memory: JudgeMemory = { misses: new Map(), factsAskedAt: null, facts: null, asks: 0 };
  private signError: string | null = null;
  private clock: () => number;

  constructor(private d: DiskLogDeps) {
    this.clock = d.now ?? Date.now;
    this.startedAt = this.clock();
    this.lanes = { log: new MacLane('log', d.state, this.clock), 'log-old': new MacLane('log-old', d.state, this.clock) };
  }

  private run(lane: 'log' | 'log-old', cmd: string, args: string[], o: MacRunOptions): Promise<MacAnswer> {
    return this.d.run ? this.d.run(lane, cmd, args, o) : this.lanes[lane].run(cmd, args, o);
  }

  cursor(): LogCursor | null {
    return this.d.state.get<LogCursor>(LOG_CURSOR_KEY);
  }

  /** Watching now, by viewing mode's own record (asked again before every child: rule 3). */
  private held(now: number): boolean {
    const w = watchingNow((k) => this.d.state.get(k), now);
    if (!w.watching) {
      this.firstHeldAt = null;
      if (this.heldMark !== null) this.heldMs += now - this.heldMark;
      this.heldMark = null;
      this.heldNow = false;
      return false;
    }
    const h = heldByViewing(w, this.firstHeldAt, this.lastRunAt, now);
    if (h) {
      this.firstHeldAt ??= now;
      this.heldMark ??= now;
      this.heldNow = true;
    }
    return h;
  }

  /** One turn: the stretches that are due, then the two signs. A turn while one runs returns at once (rule 4). */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.first) {
        this.first = false;
        // A program the Core before left behind is killed, by its number and its command line together.
        for (const lane of Object.values(this.lanes)) await lane.reap().catch(() => 'none');
      }
      this.prune();
      await this.poll();
      await this.signs();
    } finally {
      this.running = false;
    }
  }

  /** The two certain signs: judged, then told (also on a turn held by a viewing: nothing is read from the Mac here). */
  async signs(): Promise<void> {
    const now = this.clock();
    judgeSigns({ db: this.d.db, roles: this.d.roles(), readTo: this.cursor()?.readTo ?? null, countersAt: this.d.state.get<{ at?: number }>(COUNTERS_KEY)?.at ?? null, now, memory: this.memory, watch: () => watchingNow((k) => this.d.state.get(k), this.clock()), facts: (this.d.facts ?? (() => diskFactsReader.ask))(), log: this.d.log });
    await sendOwed({ db: this.d.db, roles: () => this.d.roles(), now: this.clock, tell: this.d.tell, log: this.d.log });
  }

  /** Rows past their time, once an hour, by their writer. */
  private prune(): void {
    const now = this.clock();
    const hour = Math.floor(now / HOUR);
    if (hour === this.prunedHour) return;
    this.prunedHour = hour;
    try {
      const db = this.d.db;
      db.prepare("DELETE FROM disk_events WHERE source = 'log' AND last_at < ?").run(now - 400 * DAY);
      db.prepare("DELETE FROM disk_reader_hours WHERE reader IN ('log', 'log-old', 'log-reach') AND hour < ?").run(hour - 90 * 24);
      db.prepare('DELETE FROM disk_log_polls WHERE started_at < ?').run(now - 3 * DAY);
      db.prepare('DELETE FROM disk_log_shapes WHERE last_at < ?').run(now - 30 * DAY);
    } catch (e) {
      this.d.log(`Disk log: rows past their time not dropped (${e instanceof Error ? e.message : e})`);
    }
  }

  private save(c: LogCursor): void {
    this.d.state.set(LOG_CURSOR_KEY, c);
  }

  /** The watched APFS disks whose `apfs` lines are asked for: an open row with a role, cut back to its whole disk. */
  private apfsDisks(): string[] {
    const roles = this.d.roles();
    return openAttach(this.d.db)
      .filter((r) => r.fs_type === 'apfs' && r.volume_id && roles.has(r.volume_id.toUpperCase()))
      .map((r) => r.bsd.replace(/s\d+.*$/, ''));
  }

  /** Records a gap: a stretch the watch could not read is said as a gap, never as quiet. */
  private gapEvent(from: number, to: number, why: string): void {
    this.d.db
      .prepare("INSERT INTO disk_events (at, last_at, kind, source, n, detail, fold) VALUES (?, ?, 'gap', 'log', 1, ?, ?) ON CONFLICT(fold) DO NOTHING")
      .run(from, to, JSON.stringify({ from, to, why }), `log|gap|-|${from}|${to}`);
  }

  /** The stretches that are due, oldest first, until caught up, four minutes, a viewing, or one that is not whole. */
  async poll(): Promise<void> {
    const began = this.clock();
    for (;;) {
      const now = this.clock();
      let c: LogCursor = this.cursor() ?? { readTo: now - 2 * HOUR, tail: [], tailFrom: null, span: SPAN_MS, failed: 0, failedSince: null, nextAt: null, reachAt: null, shapesDropped: 0 };
      if (c.nextAt && now < c.nextAt) return;
      if (now - c.readTo > DAY) {
        const to = now - DAY;
        inTransaction(this.d.db, () => {
          this.gapEvent(c.readTo, to, 'older than a day');
          c = { ...c, readTo: to, tail: [], tailFrom: null };
          this.save(c);
        });
      }
      const to = Math.floor(Math.min(now - MARGIN_MS, c.readTo + c.span) / 1000) * 1000;
      if (to - c.readTo < MIN) return;
      if (now - began > 4 * MIN) return;
      if (this.held(now)) {
        noteRun(this.d.db, 'log', 'held', 0, now);
        return;
      }
      let from = Math.max(c.readTo - MARGIN_MS, c.tailFrom ?? -Infinity);
      if (clockChangeNear(from, to)) from -= HOUR;
      from = Math.floor(from / 1000) * 1000;
      const whole = await this.stretch(c, from, to);
      if (!whole) return;
      if (whole === 'whole' && (c.reachAt === null || now - (c.reachAt ?? 0) > DAY)) await this.reach();
    }
  }

  /** One stretch: read, and on a whole answer store lines, poll row and cursor in one transaction. */
  private async stretch(c: LogCursor, from: number, to: number): Promise<'whole' | null> {
    const db = this.d.db;
    const started = this.clock();
    const limitMs = c.failed >= 3 ? LIMIT_LONG_MS : LIMIT_MS;
    const ans = await this.run('log', 'log', logArgv(from, to, this.apfsDisks()), { limitMs, background: true });
    if (!ans.ok && ans.why === 'busy') return null;
    this.lastRunAt = this.clock();
    noteRun(db, 'log', outcomeOf(ans), ans.ms, started);
    // Re-read after the wait (rule 3): nothing else writes the cursor, but a restart of the store may have.
    const cur = this.cursor() ?? c;
    if (!ans.ok) {
      const failed = cur.failed + 1;
      const next: LogCursor = { ...cur, failed, failedSince: cur.failedSince ?? started, why: ans.why, nextAt: failed >= 3 ? this.clock() + 15 * MIN : null };
      let gap: [number, number] | null = null;
      if (ans.why === 'cut' || ans.why === 'too-big') {
        if (cur.span > MIN_SPAN_MS) {
          next.span = Math.max(MIN_SPAN_MS, Math.floor(cur.span / 2));
          next.smallCuts = 0;
        } else if (ans.why === 'too-big' || (limitMs === LIMIT_LONG_MS && (cur.smallCuts ?? 0) + 1 >= 2)) {
          // A minute this Mac cannot read in time, or that is still too much: a recorded gap, and the watch moves on.
          gap = [cur.readTo, to];
          next.readTo = to;
          next.tail = [];
          next.tailFrom = null;
          next.smallCuts = 0;
        } else if (limitMs === LIMIT_LONG_MS) next.smallCuts = (cur.smallCuts ?? 0) + 1;
      }
      inTransaction(db, () => {
        db.prepare('INSERT INTO disk_log_polls (started_at, from_at, to_at, outcome, ms, exit_code, said) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          started,
          from,
          to,
          ans.why,
          Math.round(ans.ms),
          ans.code ?? null,
          ans.why === 'failed' ? maskSaid(ans.said ?? '') : null,
        );
        if (gap) this.gapEvent(gap[0], gap[1], ans.why);
        this.save(next);
      });
      return null;
    }
    const parsed = parseCompact(ans.stdout, from, to);
    const tail = new Set(cur.tail);
    const band = new Set((cur.band ?? []).map((b) => b.key));
    const seen = new Set<string>();
    const fresh = parsed.lines.filter((l) => {
      if (tail.has(l.key) || band.has(l.key) || seen.has(l.key)) return false;
      seen.add(l.key);
      return cur.tailFrom === null || l.at >= cur.tailFrom;
    });
    const late = fresh.filter((l) => l.at < cur.readTo).length;
    const senders: Record<string, number> = {};
    for (const l of fresh) senders[senderName(l.sender)] = (senders[senderName(l.sender)] ?? 0) + 1;
    // The new tail: the lines at or after `to − 2 min`, newest kept. A cut in the middle of one stamp would let the rest
    // of that stamp be counted again, so a cut stamp is left out whole and `tailFrom` begins after it.
    const recent = parsed.lines.filter((l) => l.at >= to - MARGIN_MS).sort((a, b) => b.at - a.at);
    let kept = recent.slice(0, TAIL_MAX);
    let tailFrom: number | null = null;
    if (recent.length > TAIL_MAX) {
      const edge = kept[kept.length - 1].at;
      if (recent[TAIL_MAX].at === edge) {
        kept = kept.filter((l) => l.at > edge);
        tailFrom = edge + 1;
      } else tailFrom = edge;
    }
    // The band: kept from four hours before a clock change to five after, so it already holds two hours of lines when the
    // first stretch is asked an hour wider (three hours before) and still does when the last one is (three after). Two
    // hours, not one: a stamp of the repeated hour may be read as the other one.
    let nextBand: LogCursor['band'];
    if (clockChangeNear(to - HOUR, to + 2 * HOUR)) {
      const byKey = new Map<string, number>();
      for (const b of cur.band ?? []) byKey.set(b.key, b.at);
      for (const l of parsed.lines) byKey.set(l.key, l.at);
      nextBand = [...byKey]
        .filter(([, at]) => at >= to - MARGIN_MS - 2 * HOUR)
        .sort((a, b) => b[1] - a[1])
        .slice(0, TAIL_MAX)
        .map(([key, at]) => ({ key, at }));
    }
    inTransaction(db, () => {
      const dayStart = (t: number) => Math.floor(t / DAY) * DAY;
      const dayRows = new Map<number, number>();
      const rowsOf = (t: number) => {
        const k = dayStart(t);
        if (!dayRows.has(k)) dayRows.set(k, Number((db.prepare('SELECT count(*) AS n FROM disk_events WHERE at >= ? AND at < ?').get(k, k + DAY) as { n: number }).n));
        return dayRows.get(k)!;
      };
      let dropped = cur.shapesDropped;
      for (const l of fresh) {
        const cl = classify(l.sender, l.words);
        const { row, part } = tieLine(db, cl, l.at);
        let kind = cl.kind;
        // An apfs line of a device no watched disk had: not one of ours, kept only as a shape.
        if (kind === 'apfs-note' && !row) kind = 'unread';
        const f: Fresh = { at: l.at, kind, unit: row?.unit_id ?? null, attach: row?.id ?? null, volume: row?.volume_id ?? null, detail: cl.detail, part: kind === 'unread' ? '-' : part, detailKey: cl.detailKey };
        const n = rowsOf(l.at);
        if (foldEvent(db, f, n >= DAY_ROWS_MAX) === 'new') dayRows.set(dayStart(l.at), n + 1);
        if (cl.shape) {
          const shape = shapeOf(l.words);
          const sender = senderName(l.sender);
          const tied = row ? 1 : 0;
          const up = db.prepare('UPDATE disk_log_shapes SET n = n + 1, tied = tied + ?, last_at = max(last_at, ?) WHERE sender = ? AND shape = ?').run(tied, l.at, sender, shape);
          if (Number(up.changes) === 0) {
            const count = Number((db.prepare('SELECT count(*) AS n FROM disk_log_shapes').get() as { n: number }).n);
            if (count >= SHAPES_MAX) dropped++;
            else db.prepare('INSERT INTO disk_log_shapes (sender, shape, n, tied, first_at, last_at) VALUES (?, ?, 1, ?, ?, ?)').run(sender, shape, tied, l.at, l.at);
          }
        }
      }
      db.prepare('INSERT INTO disk_log_polls (started_at, from_at, to_at, outcome, ms, lines, fresh, late, outside, senders, exit_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)').run(
        started,
        from,
        to,
        'whole',
        Math.round(ans.ms),
        parsed.lines.length,
        fresh.length,
        late,
        parsed.outside,
        JSON.stringify(senders),
      );
      this.save({ ...cur, readTo: to, tail: kept.map((l) => l.key), tailFrom, failed: 0, failedSince: null, why: null, nextAt: null, span: Math.min(SPAN_MS, cur.span * 2), smallCuts: 0, shapesDropped: dropped, band: nextBand });
    });
    this.heldMs = 0;
    return 'whole';
  }

  /** How far back the log reaches, and whether the tool sees anything at all: four small counts, once a day. */
  async reach(): Promise<void> {
    const now = this.clock();
    const probes: [keyof Omit<NonNullable<LogCursor['reach']>, 'at'>, number, number][] = [
      ['now10m', now - 10 * MIN, now],
      ['h24', now - DAY, now - DAY + MIN],
      ['h48', now - 2 * DAY, now - 2 * DAY + MIN],
      ['h96', now - 4 * DAY, now - 4 * DAY + MIN],
    ];
    const reach: NonNullable<LogCursor['reach']> = { at: now, now10m: 'not asked', h24: 'not asked', h48: 'not asked', h96: 'not asked' };
    for (const [k, a, b] of probes) {
      if (this.held(this.clock())) break;
      const t0 = this.clock();
      const ans = await this.run('log', 'log', ['show', '--start', localStamp(a), '--end', localStamp(b), '--style', 'compact', '--predicate', 'process == "kernel"'], { limitMs: LIMIT_MS, background: true });
      if (!ans.ok && ans.why === 'busy') break;
      noteRun(this.d.db, 'log-reach', outcomeOf(ans), ans.ms, t0);
      reach[k] = ans.ok ? parseCompact(ans.stdout).lines.length : ans.why === 'failed' ? `failed (exit code ${ans.code ?? '?'})` : ans.why;
    }
    const c = this.cursor();
    if (c) this.save({ ...c, reachAt: now, reach });
  }

  /** The old search of the report, count only: through its own lane, at background priority, never during a viewing. */
  async oldSearch(newCount: () => number): Promise<string> {
    const w = watchingNow((k) => this.d.state.get(k), this.clock());
    if (w.watching) {
      noteRun(this.d.db, 'log-old', 'held', 0, this.clock());
      return 'the old search of this section (last 2 hours): not run: somebody is watching';
    }
    const t0 = this.clock();
    const ans = await this.run('log-old', 'log', oldArgv(), { limitMs: OLD_LIMIT_MS, background: true });
    if (!(!ans.ok && ans.why === 'busy')) noteRun(this.d.db, 'log-old', outcomeOf(ans), ans.ms, t0);
    return `the old search of this section, for comparison (last 2 hours): ${oldSearchWords(ans, OLD_LIMIT_MS)}; the new one in the same 2 hours: ${newCount()} line(s)`;
  }

  get db(): Db {
    return this.d.db;
  }

  /** Home's lines of the two signs, read fresh each time (never kept with the health answer). */
  signItems(now = this.clock()): HealthItem[] {
    try {
      const items = signItems(this.d.db, this.d.roles(), now);
      this.signError = null;
      return items;
    } catch (e) {
      this.signError = e instanceof Error ? e.message : String(e);
      return [];
    }
  }

  /** For State now: from memory and Core's own tables. Never throws: a table it cannot read is said, not a failed State now. */
  now(): DiskLogNow {
    try {
      return this.nowFromTables();
    } catch (e) {
      const now = this.clock();
      const why = e instanceof Error ? e.message : String(e);
      return { now, startedAt: this.startedAt, cursor: this.cursor(), held: this.heldNow, heldMs: 0, lastWholeAt: null, polls1h: 0, ms1h: 0, kinds24: {}, otherUsb24: 0, leftBus24: 0, shown: [], gaps24: 0, newKinds: [], waitingMin: null, countedNoLine: 0, owedMin: null, signError: this.signError ?? why, stuckMin: null, tablesError: why };
    }
  }

  private nowFromTables(): DiskLogNow {
    const now = this.clock();
    const db = this.d.db;
    const q = <T>(sql: string, ...a: (number | string)[]) => db.prepare(sql).all(...a) as unknown as T[];
    const one = <T>(sql: string, ...a: (number | string)[]) => db.prepare(sql).get(...a) as unknown as T;
    const polls = one<{ n: number; ms: number | null }>('SELECT count(*) AS n, sum(ms) AS ms FROM disk_log_polls WHERE started_at >= ?', now - HOUR);
    const kinds: Record<string, number> = {};
    for (const r of q<{ kind: string; n: number }>("SELECT kind, sum(n) AS n FROM disk_events WHERE source = 'log' AND last_at >= ? GROUP BY kind", now - DAY)) kinds[r.kind] = r.n;
    const otherUsb = one<{ n: number | null }>("SELECT sum(n) AS n FROM disk_events WHERE source = 'log' AND kind = 'usb-note' AND unit_id IS NULL AND last_at >= ?", now - DAY).n ?? 0;
    const leftBus = one<{ n: number | null }>("SELECT sum(n) AS n FROM disk_events WHERE source = 'log' AND kind = 'usb-note' AND unit_id IS NOT NULL AND json_extract(detail, '$.what') != 'other' AND last_at >= ?", now - DAY).n ?? 0;
    const roles = this.d.roles();
    const shown = this.signItems(now).map((i) => {
      const told = q<{ volume_id: string; class: string }>('SELECT volume_id, class FROM disk_told').find((r) => `${key16(r.volume_id)}:${r.class}` === i.params?.key);
      return { label: (told && roles.get(told.volume_id)?.label) || 'a disk no longer watched', sign: String(i.params?.sign ?? '') };
    });
    const gaps = one<{ n: number }>("SELECT count(*) AS n FROM disk_events WHERE source = 'log' AND kind = 'gap' AND last_at >= ?", now - DAY).n;
    const newKinds: string[] = [];
    for (const r of q<{ kind: string; detail: string | null; first: number; n: number }>(
      "SELECT kind, detail, min(at) AS first, sum(n) AS n FROM disk_events WHERE source = 'log' AND kind IN ('scsi', 'storage-other') AND NOT " + OLD_NOT_READABLE + ' GROUP BY kind, detail HAVING min(at) >= ?',
      now - DAY,
    ))
      newKinds.push(`${r.kind} ×${r.n}`);
    for (const r of q<{ n: number }>('SELECT n FROM disk_log_shapes WHERE tied > 0 AND first_at >= ?', now - DAY)) newKinds.push(`a new shape tied to a disk ×${r.n}`);
    const odd = one<{ n: number | null }>("SELECT sum(n) AS n FROM disk_events WHERE source = 'log' AND kind = 'fs-damage' AND json_extract(detail, '$.why') != 'runtime' AND last_at >= ?", now - DAY).n;
    if (odd) newKinds.push(`fs-damage other than runtime ×${odd}`);
    const waiting = one<{ at: number | null }>(
      "SELECT min(at) AS at FROM disk_events WHERE source = 'log' AND counted IS NULL AND (kind = 'media' OR (kind = 'fs-damage' AND json_extract(detail, '$.why') = 'runtime'))",
    ).at;
    const countedNoLine = one<{ n: number }>(
      "SELECT count(*) AS n FROM disk_events e WHERE e.source = 'log' AND e.counted = 1 AND NOT EXISTS (SELECT 1 FROM disk_told t WHERE t.volume_id = e.volume_id AND t.class = (CASE e.kind WHEN 'media' THEN 'surface' ELSE 'structure' END))",
    ).n;
    const owed = one<{ at: number | null }>("SELECT min(COALESCE(telegram_at, shown_from)) AS at FROM disk_told WHERE telegram = 'owed'").at;
    const lastWhole = one<{ at: number | null }>("SELECT max(started_at) AS at FROM disk_log_polls WHERE outcome = 'whole'").at;
    const stuck = Math.min(...Object.values(this.lanes).map((l) => l.stuckSince() ?? Infinity));
    return {
      now,
      startedAt: this.startedAt,
      cursor: this.cursor(),
      held: this.heldNow,
      heldMs: this.heldMs + (this.heldMark !== null ? now - this.heldMark : 0),
      lastWholeAt: lastWhole,
      polls1h: polls.n,
      ms1h: polls.ms ?? 0,
      kinds24: kinds,
      otherUsb24: otherUsb,
      leftBus24: leftBus,
      shown,
      gaps24: gaps,
      newKinds,
      waitingMin: waiting === null ? null : Math.floor((now - waiting) / MIN),
      countedNoLine,
      owedMin: owed === null ? null : Math.floor((now - owed) / MIN),
      signError: this.signError,
      stuckMin: Number.isFinite(stuck) ? Math.floor((now - stuck) / MIN) : null,
    };
  }

  /** The report's two sections (6.3 and 6.4). */
  async report(o: { oldSearch?: () => Promise<string> } = {}): Promise<{ errors: string; signs: string }> {
    const now = this.clock();
    const newIn2h = () => Number((this.d.db.prepare("SELECT COALESCE(sum(fresh), 0) AS n FROM disk_log_polls WHERE outcome = 'whole' AND to_at >= ?").get(now - 2 * HOUR) as { n: number }).n);
    const old = await (o.oldSearch ?? (() => this.oldSearch(newIn2h)))().catch((e) => `the old search of this section: failed (${e instanceof Error ? e.message : e}): not known`);
    return { errors: errorsSection(this.d.db, this.cursor(), this.d.roles(), now, old), signs: signsSection(this.d.db, this.d.roles(), now, this.memory) };
  }
}

/** What the old search says, never its lines: the count and the count per sender; a cut, missing or failed search is "not known". */
export function oldSearchWords(a: MacAnswer, limitMs: number): string {
  if (!a.ok) {
    if (a.why === 'missing') return 'the log tool is not on this machine: not known';
    if (a.why === 'failed') return `failed (exit code ${a.code ?? '?'}${a.said ? `: ${a.said}` : ''}): not known`;
    if (a.why === 'busy') return 'still running from before: not known';
    return `${a.why === 'too-big' ? 'too long an answer' : a.why === 'stuck' ? 'killed and not gone' : `cut after ${Math.round(limitMs / 1000)} s`}: not known`;
  }
  const lines = parseCompact(a.stdout).lines;
  if (!lines.length) return 'none';
  const by: Record<string, number> = {};
  for (const l of lines) by[senderName(l.sender)] = (by[senderName(l.sender)] ?? 0) + 1;
  return `${lines.length} line(s) (${Object.entries(by).sort((x, y) => y[1] - x[1]).map(([s, n]) => `${s} ${n}`).join(', ')})`;
}

const utc = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
const hhmm = (t: number) => new Date(t).toISOString().slice(11, 16);
const hhmmss = (t: number) => new Date(t).toISOString().slice(11, 19);

const KINDS_FIXED = ['media', 'io-error', 'bus', 'drop', 'wake', 'not-readable', 'fs-damage', 'fsck-asked', 'journal', 'unclean-end', 'mount-note'];
/** A "device is not readable" line stored before it had its own kind (storage-other with these words). */
const OLD_NOT_READABLE = "(kind = 'storage-other' AND json_extract(detail, '$.w') = 'device is not readable')";
const KINDS_UNSURE = ['scsi', 'storage-other', 'usb-note', 'apfs-note', 'unread'];
const SENDERS = ['IOStorageFamily', 'HFS', 'IOUSBHostFamily', 'IOUSBMassStorageDriver', 'IOSCSIArchitectureModelFamily', 'IOSCSIBlockCommandsDevice', 'apfs'];

/** The role of a disk an event was tied to, or what could still tie it ("tied to no disk"): roles only, never a name. */
function roleOf(db: Db, roles: Map<string, DiskRole>, e: { attach_id: number | null; volume_id: string | null; unit_id: number | null }): string {
  const vol = e.volume_id ?? (e.attach_id ? attachById(db, e.attach_id)?.volume_id : null);
  if (vol) return roles.get(vol.toUpperCase())?.label ?? 'a disk not watched';
  return e.unit_id ? 'a disk not tied to a volume' : 'tied to no disk';
}

/**
 * "device is not readable" by the disk that wrote it (7 days): the library disk's role when the device was one of its
 * at that moment, else the device and "a device not among the library disks"; counts for 24 hours and 7 days, and the
 * time of the last. Rows stored before the kind had its own row (storage-other) are read too: their device is in the
 * fold key when they were tied to no disk.
 */
function notReadableLine(db: Db, roles: Map<string, DiskRole>, now: number): string {
  const rows = db
    .prepare(`SELECT at, last_at, n, detail, fold, attach_id, volume_id, unit_id FROM disk_events WHERE source = 'log' AND (kind = 'not-readable' OR ${OLD_NOT_READABLE}) AND last_at >= ?`)
    .all(now - 7 * DAY) as unknown as { at: number; last_at: number; n: number; detail: string | null; fold: string; attach_id: number | null; volume_id: string | null; unit_id: number | null }[];
  const by = new Map<string, { day: number; week: number; last: number }>();
  for (const r of rows) {
    const dev = (JSON.parse(r.detail ?? '{}') as { dev?: string }).dev ?? /^log\|[^|]+\|(disk\d+(?:s\d+)*)\|/.exec(r.fold)?.[1] ?? 'a device not said';
    const role = roleOf(db, roles, r);
    const who = role === 'tied to no disk' ? `${dev}, a device not among the library disks` : role;
    const g = by.get(who) ?? { day: 0, week: 0, last: 0 };
    g.week += r.n;
    if (r.last_at >= now - DAY) g.day += r.n;
    g.last = Math.max(g.last, r.last_at);
    by.set(who, g);
  }
  const parts = [...by].sort((a, b) => b[1].week - a[1].week).map(([who, g]) => `${who} ${g.day}/${g.week} (the last at ${utc(g.last)} UTC)`);
  return `"device is not readable" by disk (24 hours / 7 days): ${parts.length ? parts.join(' · ') : 'none'}`;
}

/** Report section 6.3: `Disk errors (macOS log)`. Kinds, counts, roles, device numbers and masked shapes; never a line. */
export function errorsSection(db: Db, c: LogCursor | null, roles: Map<string, DiskRole>, now: number, oldLine: string): string {
  const out: string[] = [];
  const q = <T>(sql: string, ...a: (number | string)[]) => db.prepare(sql).all(...a) as unknown as T[];
  const ago = (t: number) => `${Math.max(0, Math.round((now - t) / MIN))} minutes ago`;
  out.push(
    c ? `read whole until ${utc(c.readTo)} UTC (${ago(c.readTo)})${c.failed ? `; not whole since ${utc(c.failedSince ?? now)} UTC (${c.why ?? 'not known'})` : ''}; the tool: taskpolicy -b log show --start … --end … --style compact, by sender` : 'not read yet',
  );
  const polls = q<{ started_at: number; from_at: number; to_at: number; outcome: string; ms: number; lines: number; fresh: number; exit_code: number | null; said: string | null }>(
    'SELECT * FROM disk_log_polls ORDER BY started_at DESC, id DESC LIMIT 20',
  );
  out.push('the last 20 reads (UTC start · stretch · outcome · seconds · lines, new):');
  for (const p of polls) {
    const span = `${Math.round((p.to_at - p.from_at) / MIN)} min`;
    const s = (p.ms / 1000).toFixed(1);
    if (p.outcome === 'whole') out.push(`  ${hhmmss(p.started_at)} · ${span} · whole · ${s} s · ${p.lines}, ${p.fresh}`);
    else if (p.outcome === 'failed') out.push(`  ${hhmmss(p.started_at)} · ${span} · failed (exit code ${p.exit_code ?? '?'}${p.said ? `: ${p.said}` : ''}): not known`);
    else if (p.outcome === 'missing') out.push(`  ${hhmmss(p.started_at)} · ${span} · the log tool is not on this machine: not known`);
    else out.push(`  ${hhmmss(p.started_at)} · ${span} · ${p.outcome === 'cut' ? `cut after ${s} s` : p.outcome === 'too-big' ? 'too long an answer' : 'killed and not gone'}: not known`);
  }
  if (!polls.length) out.push('  none yet');
  const day = q<{ outcome: string; n: number; ms: number; mx: number }>('SELECT outcome, count(*) AS n, sum(ms) AS ms, max(ms) AS mx FROM disk_log_polls WHERE started_at >= ? GROUP BY outcome', now - DAY);
  const cnt = (o: string) => day.find((x) => x.outcome === o)?.n ?? 0;
  const held = Number((db.prepare("SELECT COALESCE(sum(held), 0) AS n FROM disk_reader_hours WHERE reader = 'log' AND hour >= ?").get(Math.floor((now - DAY) / HOUR)) as { n: number }).n);
  const gaps = q<{ at: number; last_at: number }>("SELECT at, last_at FROM disk_events WHERE source = 'log' AND kind = 'gap' AND last_at >= ? ORDER BY at", now - DAY);
  out.push(
    `last 24 hours: ${day.reduce((a, x) => a + x.n, 0)} reads · ${cnt('whole')} whole · ${cnt('cut') + cnt('too-big') + cnt('stuck')} cut · ${cnt('failed')} failed · ${cnt('missing')} missing; ${Math.round(day.reduce((a, x) => a + x.ms, 0) / 1000)} s in all, longest ${(Math.max(0, ...day.map((x) => x.mx)) / 1000).toFixed(1)} s; turns not run while somebody watched: ${held}; gaps: ${gaps.length ? gaps.map((g) => `${utc(g.at)} → ${utc(g.last_at)}`).join(', ') : 'none'}`,
  );
  const whole = q<{ senders: string | null; outside: number; late: number }>("SELECT senders, outside, late FROM disk_log_polls WHERE outcome = 'whole' AND to_at >= ?", now - DAY);
  const by: Record<string, number> = Object.fromEntries([...SENDERS, 'other'].map((s) => [s, 0]));
  for (const w of whole) for (const [s, n] of Object.entries(JSON.parse(w.senders ?? '{}') as Record<string, number>)) by[SENDERS.includes(s) ? s : 'other'] = (by[SENDERS.includes(s) ? s : 'other'] ?? 0) + n;
  out.push(
    `lines in 24 hours by sender: ${Object.entries(by).map(([s, n]) => `${s} ${n}`).join(' · ')} · outside their stretch ${whole.reduce((a, w) => a + w.outside, 0)} · readable only late ${whole.reduce((a, w) => a + w.late, 0)}`,
  );
  const kinds = (from: number) => Object.fromEntries(q<{ kind: string; n: number }>("SELECT kind, sum(n) AS n FROM disk_events WHERE source = 'log' AND last_at >= ? GROUP BY kind", from).map((r) => [r.kind, r.n]));
  const k1 = kinds(now - DAY);
  const k7 = kinds(now - 7 * DAY);
  const pair = (k: string) => `${k} ${k1[k] ?? 0}/${k7[k] ?? 0}`;
  out.push(`by kind, fixed readings (24 hours / 7 days): ${KINDS_FIXED.map(pair).join(' · ')}`);
  const usbTied = Number((db.prepare("SELECT COALESCE(sum(n), 0) AS n FROM disk_events WHERE source = 'log' AND kind = 'usb-note' AND unit_id IS NOT NULL AND last_at >= ?").get(now - DAY) as { n: number }).n);
  out.push(
    `by kind, not confirmed (24 hours / 7 days): ${KINDS_UNSURE.map((k) => (k === 'usb-note' ? `${pair(k)} (tied to a disk ${usbTied}, of other USB devices ${(k1[k] ?? 0) - usbTied})` : pair(k))).join(' · ')}`,
  );
  const ctr = (from: number) => Number((db.prepare("SELECT COALESCE(sum(n), 0) AS n FROM disk_events WHERE source = 'counters' AND kind = 'io-error' AND last_at >= ?").get(from) as { n: number }).n);
  out.push(`from the counters: io-error ${ctr(now - DAY)}/${ctr(now - 7 * DAY)}`);
  const grouped = (kind: string) =>
    q<{ detail: string | null; n: number; attach_id: number | null; volume_id: string | null; unit_id: number | null }>(
      "SELECT detail, sum(n) AS n, max(attach_id) AS attach_id, max(volume_id) AS volume_id, max(unit_id) AS unit_id FROM disk_events WHERE source = 'log' AND kind = ? AND last_at >= ? AND NOT " + OLD_NOT_READABLE + ' GROUP BY detail, COALESCE(unit_id, -1) ORDER BY n DESC LIMIT 20',
      kind,
      now - 7 * DAY,
    );
  const scsi = grouped('scsi').map((r) => {
    const d = JSON.parse(r.detail ?? '{}') as { sense?: string[]; ret?: string };
    return `${d.sense ? `sense ${d.sense.join(', ')}` : `returned ${d.ret ?? '?'}`} ×${r.n} (${roleOf(db, roles, r)})`;
  });
  out.push(`scsi by its numbers (7 days): ${scsi.length ? scsi.join(' · ') : 'none'}`);
  const other = grouped('storage-other').map((r) => `"${(JSON.parse(r.detail ?? '{}') as { w?: string }).w ?? '?'}" ×${r.n} (${roleOf(db, roles, r)})`);
  out.push(`storage-other by its words (7 days): ${other.length ? other.join(' · ') : 'none'}`);
  out.push(notReadableLine(db, roles, now));
  const shapes = q<{ sender: string; shape: string; n: number; tied: number }>('SELECT sender, shape, n, tied FROM disk_log_shapes WHERE last_at >= ? ORDER BY n DESC LIMIT 30', now - 7 * DAY);
  out.push(`lines that fit no row, by shape (7 days, the 30 most frequent)${c?.shapesDropped ? `; shapes not kept (the table is full): ${c.shapesDropped}` : ''}:`);
  for (const s of shapes) out.push(`  ${s.sender} ×${s.n} (tied ${s.tied})  ${s.shape}`);
  if (!shapes.length) out.push('  none');
  out.push('around each leaving and coming of a disk (7 days; seconds from the first line of that minute):');
  const changes = attachChangedSince(db, now - 7 * DAY);
  let around = 0;
  for (const a of changes) {
    const role = (a.volume_id && roles.get(a.volume_id.toUpperCase())?.label) || `drive ${a.unit_id}`;
    const ends: [string, number, number][] = [];
    if (a.ended_at) ends.push([`left, missed by the sample at ${utc(a.ended_at).slice(0, 16)} UTC`, a.last_at - NEAR, a.ended_at + NEAR]);
    if (a.first_at >= now - 7 * DAY) ends.push([`came as ${a.bsd}, first seen by the sample at ${utc(a.first_at).slice(0, 16)} UTC`, (a.seen_after ?? a.first_at - NEAR) - NEAR, a.first_at + NEAR]);
    for (const [what, f, t] of ends) {
      const ev = q<{ at: number; kind: string; n: number; detail: string | null }>(
        "SELECT at, kind, n, detail FROM disk_events WHERE source = 'log' AND unit_id = ? AND at >= ? AND at <= ? ORDER BY at LIMIT 12",
        a.unit_id,
        f,
        t,
      );
      const base = ev[0]?.at ?? f;
      const d = (x: string | null) => ((v) => (v ? `(${v})` : ''))((JSON.parse(x ?? '{}') as { what?: string }).what);
      out.push(`  ${role}, ${what}: ${ev.length ? ev.map((e) => `+${((e.at - base) / 1000).toFixed(1)} ${e.kind}${d(e.detail)}${e.n > 1 ? ` ×${e.n}` : ''}`).join(' · ') : 'no line of the log'}`);
      around++;
    }
  }
  if (!around) out.push('  none');
  out.push(oldLine);
  const r = c?.reach;
  const rv = (v: number | string) => (typeof v === 'number' ? `${v} lines` : v);
  out.push(r ? `how far back the log reaches (asked ${utc(r.at).slice(0, 16)} UTC): the last 10 minutes ${rv(r.now10m)} · a minute 24 hours ago ${rv(r.h24)} · 48 hours ago ${rv(r.h48)} · 96 hours ago ${rv(r.h96)}` : 'how far back the log reaches: not asked yet');
  out.push(`the Mac's own check logs: ${['/var/log/fsck_hfs.log', '/var/log/fsck_apfs.log'].map(checkLog).join(' · ')}`);
  return out.join('\n');
}
const NEAR = 120_000;

/** Whether Core's user can read one of the Mac's own check logs (on the Mac's own disk). Nothing of it is read. */
function checkLog(p: string): string {
  try {
    fs.accessSync(p, fs.constants.R_OK);
    return `${p} readable, ${fs.statSync(p).size} bytes`;
  } catch (e) {
    return `${p} ${(e as { code?: string }).code === 'ENOENT' ? 'not there' : 'not readable'}`;
  }
}

/** The State now line (6.2). `d` absent: no instance (not a Mac, or its start threw: `startError`). */
export function diskLogLine(d: DiskLogNow | undefined, now: number, startError: string | null = diskLogStart.error, platform: string = process.platform): { machine: string; state: string; detail?: string; broken: string[] } {
  const machine = 'Disk health: log';
  if (!d) {
    if (platform !== 'darwin') return { machine, state: 'not running (not a Mac)', broken: [] };
    return startError ? { machine, state: `not running (${startError})`, broken: [`not running (${startError})`] } : { machine, state: 'not running (not started)', broken: [] };
  }
  const c = d.cursor;
  const broken: string[] = [];
  let state: string;
  if (d.held) state = `held: somebody is watching (read until ${c ? hhmm(c.readTo) : 'not yet'} UTC)`;
  else if (c?.failed) state = `not read whole since ${hhmm(c.failedSince ?? now)} UTC (${c.why ?? 'not known'})`;
  else state = c ? `read whole until ${hhmm(c.readTo)} UTC` : 'not read yet';
  const kinds = Object.entries(d.kinds24).filter(([k]) => k !== 'gap').map(([k, n]) => `${k} ${n}${k === 'usb-note' ? ` (${d.otherUsb24} of other USB devices${d.leftBus24 ? `; a watched disk left the USB bus ${d.leftBus24}` : ''})` : ''}`);
  const detail = `${d.polls1h} polls, ${(d.ms1h / 1000).toFixed(1)} s in the last hour; in 24 hours: ${kinds.length ? kinds.join(', ') : 'no line'}; shown on Home: ${d.shown.length ? d.shown.map((s) => `${s.label} ${s.sign}`).join(', ') : 'none'}; gaps in 24 hours: ${d.gaps24}`;
  const since = Math.max(d.lastWholeAt ?? 0, d.startedAt);
  const notWhole = Math.floor((now - since - d.heldMs) / MIN);
  if (!d.held && notWhole >= 60) broken.push(`the log was not read whole for ${notWhole} minutes (${c?.why ?? 'not read yet'})`);
  if (d.ms1h > 180_000) broken.push(`the log reads cost ${Math.round(d.ms1h / 1000)} s in the last hour`);
  if (d.gaps24) broken.push('the watch has been blind for a day: a gap was recorded');
  if (d.newKinds.length) broken.push(`a kind not read before: ${d.newKinds.length} line(s) in 24 hours (${d.newKinds.join(', ')})`);
  if (d.waitingMin !== null && d.waitingMin > 30) broken.push(`a certain sign has waited ${d.waitingMin} minutes to be judged`);
  if (d.countedNoLine) broken.push('a sign that counted has no line');
  if (d.owedMin !== null && d.owedMin > 30) broken.push(`a message about a disk is owed for ${d.owedMin} minutes`);
  if (d.tablesError) broken.push(`the watch's own tables could not be read: ${d.tablesError}`);
  if (d.signError) broken.push(`the Home line of disk signs could not be read: ${d.signError}`);
  if (d.stuckMin !== null && d.stuckMin >= 2) broken.push(`a reader's program has not ended ${d.stuckMin} minutes after it was killed`);
  return { machine, state, detail, broken };
}

// ---------------------------------------------------------------------------------------------------
// Starting and stopping (from index.ts only: no test ever starts a timer).

export const diskLog: { instance: DiskLog | null } = { instance: null };
/** Why `startDiskLog` threw (State now says `not running (<why>)` with `!!`). */
export const diskLogStart: { error: string | null } = { error: null };

export function startDiskLog(d: DiskLogDeps): () => void {
  try {
    // A database without step 1's tables (a throw here) must not stop Core from listening.
    d.db.prepare('SELECT 1 FROM disk_log_polls LIMIT 1').get();
    d.db.prepare('SELECT 1 FROM disk_told LIMIT 1').get();
    const w = new DiskLog(d);
    diskLog.instance = w;
    diskLogStart.error = null;
    const turn = () => void w.tick().catch((e) => d.log(`Disk log: a turn failed (${e instanceof Error ? e.message : e})`));
    const first = setTimeout(turn, 90_000);
    first.unref();
    const every = setInterval(turn, 5 * MIN);
    every.unref();
    return () => {
      clearTimeout(first);
      clearInterval(every);
      for (const l of Object.values(w.lanes)) l.stop();
    };
  } catch (e) {
    diskLogStart.error = e instanceof Error ? e.message : String(e);
    d.log(`Disk log: not started (${diskLogStart.error})`);
    return () => {};
  }
}

