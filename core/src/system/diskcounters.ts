/**
 * Disk health, step 1 ("measure first"), the counters' half: once a minute the kernel's twelve counters of every disk,
 * from the Mac's registry (`ioreg`), kept per drive as hourly sums; when each drive was attached and when it was no
 * longer there; which USB place and serial carry it; when the Mac started. It decides nothing and tells nobody: State
 * now and two report sections print what it measured, by role only.
 *
 * What it never does: read, list, stat or write anything on a disk (it reads the Mac's registry, which is in memory);
 * send a command to a disk; ask about a volume other than through the facts reader of "Library disks — what they are"
 * (`system/diskwhat.ts`), and that one only for a disk just attached; run while somebody watches; read a failed, cut,
 * missing or oddly shaped answer as "gone" or "none" (it is "could not find out": no row ends, nothing moves). Its
 * only writes are rows of Core's own database and its record `health.counters`.
 *
 * Its tables, its runner and its lookups are in the shared seam (`diskwatchseam.ts`). See docs/STATE-MACHINES.md,
 * "Disk health: the counters and the attach history".
 */
import { inTransaction, type Db } from '../db.ts';
import { parsePlist } from './disks.ts';
import {
  COUNTERS_KEY,
  MacLane,
  heldByViewing,
  key16,
  noteRun,
  openAttach,
  outcomeOf,
  watchingNow,
  type AttachRow,
  type DiskFacts,
  type DiskRole,
  type MacAnswer,
  type MacRunOptions,
  type RunOutcome,
} from './diskwatchseam.ts';

// ---------------------------------------------------------------------------------------------------
// The commands. Each is started through the seam's lane: under `taskpolicy -b` (taskpolicy.c: `-b` runs the program
// at background priority, with the same pid; exit code 66 when the program is not there), a whole-millisecond limit,
// SIGKILL, no shell.

/** `-r -c` prints the matching objects with their subtrees, `-l` their properties, `-w 0` uncut lines, `-a` an XML list. */
export const COUNTERS_CMD = { cmd: 'ioreg', args: ['-r', '-c', 'IOBlockStorageDriver', '-l', '-w', '0', '-a'], limitMs: 5_000 };
export const USB_CMD = { cmd: 'ioreg', args: ['-r', '-c', 'IOUSBHostDevice', '-l', '-w', '0', '-a'], limitMs: 10_000 };
export const BOOT_CMD = { cmd: 'sysctl', args: ['-n', 'kern.boottime'], limitMs: 5_000 };
export const WAKE_CMD = { cmd: 'sysctl', args: ['-n', 'kern.waketime'], limitMs: 5_000 };
/**
 * The report's "Disk speed now": every disk (`-n 16`; without it iostat shows four, and two of the owner's disks never
 * appeared), four rounds two seconds apart. The kill nothing ignores: the answer comes only once the program ended.
 */
export const IOSTAT_NOW = { args: ['-d', '-n', '16', '-c', '4', '-w', '2'], options: { timeout: 15_000, killSignal: 'SIGKILL' as const } };

const TICK_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A Mac whose start time moved by more than this restarted. */
const BOOT_SLACK_MS = 5_000;
/** Asked this many times about a new object with no answer: its history begins as "new", bus not known. */
const USB_TRIES = 10;
/** A library disk left untied is asked about again at most this often (askAgain), once attached this long. */
const ASK_AGAIN_MS = 20 * 60_000;
const ATTACHED_BEFORE_ASK_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------------
// The twelve counters, by their exact names (IOBlockStorageDriver.h, kIOBlockStorageDriverStatistics*Key; the two
// "Time" pairs in nanoseconds).

export const STAT_NAMES = [
  'Bytes (Read)',
  'Bytes (Write)',
  'Errors (Read)',
  'Errors (Write)',
  'Latency Time (Read)',
  'Latency Time (Write)',
  'Operations (Read)',
  'Operations (Write)',
  'Retries (Read)',
  'Retries (Write)',
  'Total Time (Read)',
  'Total Time (Write)',
] as const;
const RB = 0, WB = 1, RE = 2, WE = 3, RO = 6, WO = 7, RT = 10, WT = 11;
/** The twelve numbers; null: not printed by the registry (not known, never 0). */
export type Totals = (number | null)[];

export interface DriverObject {
  /** The registry's id of the driver object (IORegistryEntryID). */
  id: number;
  totals: Totals;
  /** The whole disk's device name, '?' when none is printed below the driver. */
  bsd: string;
  /** Every device name below it. */
  under: string[];
  size: number | null;
}
export type CountersParse = { ok: true; disks: DriverObject[]; skipped: number } | { ok: false; shape: string[] };

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Dict) : null);
const intOf = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0 ? v : null);
const BSD = /^disk\d+(s\d+)*$/;
const children = (d: Dict): Dict[] => (Array.isArray(d.IORegistryEntryChildren) ? (d.IORegistryEntryChildren.map(dict).filter(Boolean) as Dict[]) : []);

/** A value's type for the kept shape: never the value. */
function typeOf(v: unknown): string {
  if (Array.isArray(v)) return `array(${v.length})`;
  if (v && typeof v === 'object') return `dict(${Object.keys(v).length})`;
  return typeof v === 'boolean' ? 'bool' : typeof v;
}
const safeKey = (k: string) => k.replace(/[^\w ()./:-]/g, '?').slice(0, 60);

/** The shape of an answer not in the expected form, for the report: the top's type, the count, the first object's keys with their types. */
function shapeOf(top: unknown, expect: string): string[] {
  if (!Array.isArray(top)) return [`top: ${top === null ? 'not a property list' : typeOf(top).replace(/\(\d+\)$/, '')} (expected an array)`];
  const out = [`top: array of ${top.length}; ${expect}`];
  const first = dict(top[0]);
  if (first) out.push(`object 1: ${Object.keys(first).sort().slice(0, 38).map((k) => `${safeKey(k)}: ${typeOf(first[k])}`).join(', ')}`);
  return out.slice(0, 40);
}

/** Every device name below a dictionary, through any nesting of children, at most 12 deep. */
function namesBelow(d: Dict, depth = 0, into: string[] = []): string[] {
  if (depth > 12) return into;
  for (const c of children(d)) {
    const n = c['BSD Name'];
    if (typeof n === 'string' && BSD.test(n) && !into.includes(n)) into.push(n);
    namesBelow(c, depth + 1, into);
  }
  return into;
}

/**
 * The counters' answer (`ioreg -r -c IOBlockStorageDriver -l -w 0 -a`). With `-a -r -c` the top is an array of the
 * matching objects, each with its properties, `IORegistryEntryID` and its children under `IORegistryEntryChildren`
 * (IORegistryEntry archive form); the driver keeps its counters under `Statistics`; a disk or partition object
 * (IOMedia) carries `BSD Name`, `Whole`, `Size`. Nothing else is read: no name, no product, no serial.
 */
export function parseCounters(text: string): CountersParse {
  if (!text.trim()) return { ok: false, shape: ['empty answer'] };
  const top = parsePlist(text);
  if (!Array.isArray(top)) return { ok: false, shape: shapeOf(top, '') };
  const disks: DriverObject[] = [];
  let skipped = 0;
  for (const item of top) {
    const d = dict(item);
    const id = d ? intOf(d.IORegistryEntryID) : null;
    const stats = d ? dict(d.Statistics) : null;
    if (!d || id === null || !stats) {
      skipped++;
      continue;
    }
    const totals = STAT_NAMES.map((n) => intOf(stats[n]));
    const under = namesBelow(d);
    const wholeChild = children(d).find((c) => c.Whole === true && typeof c['BSD Name'] === 'string' && BSD.test(c['BSD Name'] as string));
    const shortest = [...under].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
    const bsd = (wholeChild?.['BSD Name'] as string | undefined) ?? shortest ?? '?';
    const sizeFrom = wholeChild ?? children(d).find((c) => c['BSD Name'] === bsd);
    disks.push({ id, totals, bsd, under, size: sizeFrom ? intOf(sizeFrom.Size) : null });
  }
  if (!disks.length) return { ok: false, shape: shapeOf(top, 'no object has both an IORegistryEntryID and Statistics') };
  return { ok: true, disks, skipped };
}

// ---------------------------------------------------------------------------------------------------
// The USB question. Not seen on the owner's Mac: which properties a USB device prints here. So the names below are
// looked for, a missing one is "not printed" (null), and the key names are kept for the report. Fixed by Apple's
// source (IORegistryEntry archive form): a device behind a hub is nested in the hub's dictionary, printed once.

export interface UsbDevice {
  location: number | null;
  /** The locationID of the nearest USB device above it (null: none). */
  hub: number | null;
  serialKey: string | null;
  productKeys: string[];
  /** The driver objects (IORegistryEntryID with Statistics) below it and not below a deeper USB device. */
  drivers: number[];
  smart: boolean;
  /** The device dictionary's key names, sorted, 80 at most (names, never values). */
  keys: string[];
}
export type UsbParse = { ok: true; devices: UsbDevice[] } | { ok: false; shape: string[] };

const firstString = (d: Dict, names: string[]): string | null => {
  for (const n of names) if (typeof d[n] === 'string' && (d[n] as string).trim()) return (d[n] as string).trim();
  return null;
};

export function parseUsb(text: string): UsbParse {
  if (!text.trim()) return { ok: false, shape: ['empty answer'] };
  const top = parsePlist(text);
  if (!Array.isArray(top)) return { ok: false, shape: shapeOf(top, '') };
  const devices: UsbDevice[] = [];
  const isDevice = (d: Dict) => d.IOObjectClass === 'IOUSBHostDevice';
  // Below a device, down to the next device: its drivers, product names of storage nubs, S.M.A.R.T. flags.
  const inside = (d: Dict, dev: UsbDevice, depth: number) => {
    if (depth > 24) return;
    for (const c of children(d)) {
      if (isDevice(c)) {
        walk(c, dev.location, depth + 1);
        continue;
      }
      const id = intOf(c.IORegistryEntryID);
      if (id !== null && dict(c.Statistics)) dev.drivers.push(id);
      const chars = dict(c['Device Characteristics']);
      const pn = chars && typeof chars['Product Name'] === 'string' ? (chars['Product Name'] as string).trim() : '';
      if (pn) dev.productKeys.push(key16(pn));
      if (c['SMART Capable'] === true || c['NVMe SMART Capable'] === true) dev.smart = true;
      inside(c, dev, depth + 1);
    }
  };
  const walk = (d: Dict, hub: number | null, depth: number) => {
    if (depth > 24) return;
    if (!isDevice(d)) {
      for (const c of children(d)) walk(c, hub, depth + 1);
      return;
    }
    const serial = firstString(d, ['USB Serial Number', 'kUSBSerialNumberString']);
    const dev: UsbDevice = {
      location: intOf(d.locationID),
      hub,
      serialKey: serial ? key16(serial) : null,
      productKeys: ['USB Product Name', 'kUSBProductString'].flatMap((n) => (typeof d[n] === 'string' && (d[n] as string).trim() ? [key16((d[n] as string).trim())] : [])),
      drivers: [],
      smart: d['SMART Capable'] === true || d['NVMe SMART Capable'] === true,
      keys: Object.keys(d).sort().slice(0, 80).map(safeKey),
    };
    devices.push(dev);
    inside(d, dev, depth + 1);
    dev.productKeys = [...new Set(dev.productKeys)];
  };
  let dicts = 0;
  for (const item of top) {
    const d = dict(item);
    if (!d) continue;
    dicts++;
    walk(d, null, 0);
  }
  if (top.length && !dicts) return { ok: false, shape: shapeOf(top, 'no dictionary in it') };
  return { ok: true, devices };
}

/** What the USB answer says of one driver object. */
export interface UsbOf {
  bus: 'usb' | 'not-usb' | 'unknown';
  location: number | null;
  hub: number | null;
  /** Null: none printed, or another attached disk's device prints the same (identical bridges). */
  serialKey: string | null;
  serialShared: boolean;
  productKeys: string[];
  smart: boolean;
  keys: string[];
}
export function usbOf(p: UsbParse | null, id: number): UsbOf {
  const none: UsbOf = { bus: 'unknown', location: null, hub: null, serialKey: null, serialShared: false, productKeys: [], smart: false, keys: [] };
  if (!p?.ok) return none;
  const dev = p.devices.find((d) => d.drivers.includes(id));
  if (!dev) return { ...none, bus: 'not-usb' };
  // A serial is an identity only when no other attached disk's device prints the same (one bridge for two bays, or
  // identical bridges that print one string): then it is none.
  const same = dev.serialKey ? p.devices.filter((d) => d.serialKey === dev.serialKey).reduce((n, d) => n + d.drivers.length, 0) : 0;
  const shared = same > 1;
  return { bus: 'usb', location: dev.location, hub: dev.hub, serialKey: shared ? null : dev.serialKey, serialShared: shared, productKeys: dev.productKeys, smart: dev.smart, keys: dev.keys };
}

/** `sysctl -n kern.boottime` prints `{ sec = 1763884872, usec = 512345 } Sun Nov 23 08:01:12 2026`: the seconds, as ms. */
export function parseBoot(text: string): number | null {
  const m = /\bsec = (\d{9,11})\b/.exec(text);
  return m ? Number(m[1]) * 1000 : null;
}

// ---------------------------------------------------------------------------------------------------
// The stored record, and one sample stepped into rows (pure).

export interface DiskRec {
  attach: number;
  unit: number;
  totals: Totals;
  /** Minute samples in a row with no transfer (also counted across a gap the totals prove still). */
  stillRun: number;
  /** This hour's milliseconds per read of the minute samples that count (the hour's median and worst come from them). */
  ms: number[];
  hour: number;
  /** When `totals` were read. */
  at: number;
}
export interface WaitRec {
  since: number;
  tries: number;
  totals: Totals;
  bsd: string;
  under: string[];
  size: number | null;
  /** The sample before the one that first saw it (null: none before). */
  after: number | null;
}
export interface CountersRecord {
  /** The last whole sample; moves only with one. */
  at: number | null;
  /** When the Mac started and last woke (ms; null: not read). */
  boot: number | null;
  wake: number | null;
  /** The Mac's disk sleep in minutes, from the facts reader (0: never; null: not known). */
  sleepMin: number | null;
  /** When the facts reader last answered (not null). */
  factsAt: number | null;
  disks: Record<string, DiskRec>;
  waiting: Record<string, WaitRec>;
}
export const emptyRecord = (): CountersRecord => ({ at: null, boot: null, wake: null, sleepMin: null, factsAt: null, disks: {}, waiting: {} });

function readRecord(get: <T>(k: string) => T | null): CountersRecord {
  const r = get<Partial<CountersRecord>>(COUNTERS_KEY);
  if (!r || typeof r !== 'object') return emptyRecord();
  return {
    at: typeof r.at === 'number' ? r.at : null,
    boot: typeof r.boot === 'number' ? r.boot : null,
    wake: typeof r.wake === 'number' ? r.wake : null,
    sleepMin: typeof r.sleepMin === 'number' ? r.sleepMin : null,
    factsAt: typeof r.factsAt === 'number' ? r.factsAt : null,
    disks: dict(r.disks) ? (r.disks as Record<string, DiskRec>) : {},
    waiting: dict(r.waiting) ? (r.waiting as Record<string, WaitRec>) : {},
  };
}

export interface HourDelta {
  /** The driver object's id: the writer finds its drive. */
  id: number;
  hour: number;
  sums: { read_ops: number; read_bytes: number; read_ns: number; write_ops: number; write_bytes: number; write_ns: number; read_errors: number; write_errors: number };
  samples: number;
  busy: number;
  touch: number;
  idleRun: number;
  wakes: number;
  p50: number | null;
  max: number | null;
  readMbps: number | null;
  writeMbps: number | null;
}
export interface NewAttach {
  id: number;
  bsd: string;
  under: string[];
  size: number | null;
  firstAt: number;
  seenAfter: number | null;
  usb: UsbOf;
}
export interface Step {
  record: CountersRecord;
  ends: { id: number; attach: number; how: 'gone' | 'mac-restart' }[];
  seen: { id: number; attach: number; under: string[] }[];
  creates: NewAttach[];
  hours: HourDelta[];
  errors: { id: number; read: number; write: number }[];
}

const hourOf = (t: number) => Math.floor(t / HOUR_MS);
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** A disk's numbers between two readings of the same driver object. */
function stepDisk(d: DiskRec, o: DriverObject, now: number, sleepMin: number | null): HourDelta {
  const dt = now - d.at;
  const delta = o.totals.map((v, i) => (v !== null && d.totals[i] !== null && d.totals[i] !== undefined ? v - (d.totals[i] as number) : null));
  const pos = (i: number) => Math.max(0, delta[i] ?? 0);
  const hour = hourOf(now);
  if (d.hour !== hour) {
    d.ms = [];
    d.hour = hour;
  }
  const h: HourDelta = {
    id: o.id,
    hour,
    sums: { read_ops: pos(RO), read_bytes: pos(RB), read_ns: pos(RT), write_ops: pos(WO), write_bytes: pos(WB), write_ns: pos(WT), read_errors: pos(RE), write_errors: pos(WE) },
    samples: 0,
    busy: 0,
    touch: 0,
    idleRun: 0,
    wakes: 0,
    p50: null,
    max: null,
    readMbps: null,
    writeMbps: null,
  };
  const transfers = delta[RO] !== null && delta[WO] !== null ? (delta[RO] as number) + (delta[WO] as number) : null;
  // A minute sample: 45 to 150 seconds after the reading before, the same driver object. Speeds, busy and still
  // minutes come only from these; the sums above come from every reading (the totals lose nothing).
  if (dt >= 45_000 && dt <= 150_000) {
    h.samples = 1;
    let wake = false;
    if (transfers === null) d.stillRun = 0;
    else if (transfers > 10) {
      h.busy = 1;
      // The first busy minute after standing still at least the Mac's disk sleep time: a wake-up (left out of the
      // milliseconds: the spin-up is in it). With the sleep time not known, or 0 (never), none is counted.
      wake = !!sleepMin && sleepMin > 0 && d.stillRun >= sleepMin;
      if (wake) h.wakes = 1;
      d.stillRun = 0;
    } else if (transfers >= 1) {
      h.touch = 1;
      d.stillRun = 0;
    } else {
      d.stillRun += 1;
      h.idleRun = d.stillRun;
    }
    const reads = delta[RO] ?? 0;
    // A time that did not move while 50 reads were done is a counter this bridge does not fill: no milliseconds, not 0.
    if (h.busy && !wake && reads >= 50 && delta[RT] !== null && (delta[RT] as number) > 0) d.ms.push(round3((delta[RT] as number) / reads / 1e6));
    if (reads > 0 && delta[RB] !== null && (delta[RB] as number) / reads >= 262_144) h.readMbps = round3((delta[RB] as number) / (dt / 1000) / 1e6);
    const writes = delta[WO] ?? 0;
    if (writes > 0 && delta[WB] !== null && (delta[WB] as number) / writes >= 262_144) h.writeMbps = round3((delta[WB] as number) / (dt / 1000) / 1e6);
  } else if (transfers === 0) {
    // No transfer at all across the gap: the totals prove the disk stood still all along.
    d.stillRun += Math.round(dt / 60_000);
    h.idleRun = d.stillRun;
  } else d.stillRun = 0;
  h.p50 = median(d.ms);
  h.max = d.ms.length ? Math.max(...d.ms) : null;
  d.totals = o.totals;
  d.at = now;
  return h;
}

const wentDown = (before: Totals, after: Totals) => after.some((v, i) => v !== null && before[i] !== null && before[i] !== undefined && v < (before[i] as number));

/**
 * One whole, well-shaped sample stepped against the record. Pure: it returns the rows to write and the new record
 * (with `attach` and `unit` of new disks left for the writer, which finds the drive).
 * `usb`: the USB question's answer in this tick (null: not asked, or no whole answer); `usbAsked`: it was asked.
 */
export function stepSample(
  prev: CountersRecord,
  sample: DriverObject[],
  now: number,
  ctx: { boot: number | null; wake?: number | null; usb: UsbParse | null; usbAsked: boolean },
): Step {
  const rec: CountersRecord = JSON.parse(JSON.stringify(prev));
  const out: Step = { record: rec, ends: [], seen: [], creates: [], hours: [], errors: [] };
  const prevAt = rec.at;
  // The Mac restarted: every open row ends as such, and every object is new (the registry's ids start again).
  const restarted = rec.boot !== null && ctx.boot !== null && Math.abs(rec.boot - ctx.boot) > BOOT_SLACK_MS;
  if (restarted) {
    for (const [id, d] of Object.entries(rec.disks)) out.ends.push({ id: Number(id), attach: d.attach, how: 'mac-restart' });
    rec.disks = {};
    rec.waiting = {};
  }
  if (ctx.boot !== null) rec.boot = ctx.boot;
  if (ctx.wake !== undefined && ctx.wake !== null) rec.wake = ctx.wake;
  const byId = new Map(sample.map((o) => [o.id, o]));
  const fresh: DriverObject[] = [];
  for (const [key, d] of Object.entries(rec.disks)) {
    const o = byId.get(Number(key));
    if (!o || wentDown(d.totals, o.totals)) {
      // Gone (said only by a whole sample), or totals that went down: it left and came back within the minute.
      out.ends.push({ id: Number(key), attach: d.attach, how: 'gone' });
      delete rec.disks[key];
      if (o) fresh.push(o);
      continue;
    }
    const h = stepDisk(d, o, now, rec.sleepMin);
    out.hours.push(h);
    if (h.sums.read_errors || h.sums.write_errors) out.errors.push({ id: o.id, read: h.sums.read_errors, write: h.sums.write_errors });
    out.seen.push({ id: o.id, attach: d.attach, under: o.under });
  }
  for (const o of sample) if (!rec.disks[o.id] && !fresh.includes(o)) fresh.push(o);
  // Objects that waited and are gone before their drive was known: no row was ever made.
  for (const key of Object.keys(rec.waiting)) if (!byId.has(Number(key))) delete rec.waiting[key];
  for (const o of fresh) {
    const w: WaitRec = rec.waiting[o.id] && !wentDown(rec.waiting[o.id].totals, o.totals)
      ? rec.waiting[o.id]
      : { since: now, tries: 0, totals: o.totals, bsd: o.bsd, under: [], size: o.size, after: restarted ? (ctx.boot ?? prevAt) : (prevAt ?? rec.boot) };
    w.bsd = o.bsd;
    w.size = o.size ?? w.size;
    w.under = [...new Set([...w.under, ...o.under])];
    if (ctx.usbAsked && !ctx.usb?.ok) w.tries += 1;
    const answered = !!ctx.usb?.ok;
    if (!answered && w.tries < USB_TRIES) {
      rec.waiting[o.id] = w;
      continue;
    }
    delete rec.waiting[o.id];
    const usb = answered ? usbOf(ctx.usb, o.id) : usbOf(null, o.id);
    out.creates.push({ id: o.id, bsd: o.bsd, under: w.under, size: w.size, firstAt: w.since, seenAfter: w.after, usb });
    const d: DiskRec = { attach: -1, unit: -1, totals: w.totals, stillRun: 0, ms: [], hour: hourOf(now), at: w.since };
    rec.disks[o.id] = d;
    if (w.since !== now) {
      const h = stepDisk(d, o, now, rec.sleepMin);
      out.hours.push(h);
      if (h.sums.read_errors || h.sums.write_errors) out.errors.push({ id: o.id, read: h.sums.read_errors, write: h.sums.write_errors });
    } else out.hours.push(stepDisk(d, o, now, rec.sleepMin));
  }
  rec.at = now;
  return out;
}

// ---------------------------------------------------------------------------------------------------
// The writer: one sample's rows and the new record, in one transaction (all or nothing).

type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
const words = (xs: string[]) => ` ${[...new Set(xs)].join(' ')} `.replace(/^ {2}$/, ' ');

function findUnit(db: Db, a: NewAttach): { unit: number; how: 'serial' | 'place-and-size' | 'new' } {
  if (a.usb.serialKey) {
    const u = db.prepare('SELECT unit_id FROM disk_units WHERE serial_key = ? ORDER BY last_at DESC LIMIT 1').get(a.usb.serialKey) as { unit_id: number } | undefined;
    if (u) return { unit: u.unit_id, how: 'serial' };
    return { unit: -1, how: 'serial' };
  }
  // Place and size: only a drive none of whose rows is open (two bridges that print one serial are two drives).
  if (a.usb.bus !== 'unknown' && a.size !== null) {
    const u = db
      .prepare(
        `SELECT u.unit_id FROM disk_units u WHERE u.bus = ? AND u.location IS ? AND u.size = ?
         AND NOT EXISTS (SELECT 1 FROM disk_attach a WHERE a.unit_id = u.unit_id AND a.ended_at IS NULL) ORDER BY u.last_at DESC LIMIT 1`,
      )
      .get(a.usb.bus, a.usb.location, a.size) as { unit_id: number } | undefined;
    if (u) return { unit: u.unit_id, how: 'place-and-size' };
  }
  return { unit: -1, how: 'new' };
}

export function writeStep(db: Db, state: Store, s: Step, now: number): { created: number[] } {
  return inTransaction(db, () => {
    const created: number[] = [];
    const endRow = db.prepare('UPDATE disk_attach SET ended_at = ?, ended_how = ? WHERE id = ? AND ended_at IS NULL');
    for (const e of s.ends) endRow.run(now, e.how, e.attach);
    const unitOf = new Map<number, number>();
    for (const x of s.seen) {
      const row = db.prepare('SELECT unit_id, bsd_under FROM disk_attach WHERE id = ?').get(x.attach) as { unit_id: number; bsd_under: string } | undefined;
      if (!row) continue;
      unitOf.set(x.id, row.unit_id);
      // A name is never taken out while the row is open: a disk's partitions can appear a minute after it.
      const under = words([...row.bsd_under.trim().split(/\s+/).filter(Boolean), ...x.under]);
      db.prepare('UPDATE disk_attach SET last_at = ?, bsd_under = ? WHERE id = ?').run(now, under, x.attach);
    }
    for (const a of s.creates) {
      const found = findUnit(db, a);
      let unit = found.unit;
      if (unit < 0) {
        unit = Number(
          db
            .prepare('INSERT INTO disk_units (serial_key, location, size, product_keys, bus, hub, tied_by, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(a.usb.serialKey, a.usb.location, a.size, words(a.usb.productKeys), a.usb.bus, a.usb.hub, found.how, a.firstAt, now).lastInsertRowid,
        );
      } else {
        db.prepare('UPDATE disk_units SET location = ?, hub = ?, product_keys = ?, size = COALESCE(?, size), bus = ?, tied_by = ?, last_at = ? WHERE unit_id = ?').run(
          a.usb.location,
          a.usb.hub,
          words(a.usb.productKeys),
          a.size,
          a.usb.bus,
          found.how,
          now,
          unit,
        );
      }
      const attach = Number(
        db
          .prepare('INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, location, seen_after, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(unit, a.id, a.bsd, words(a.under), a.usb.location, a.seenAfter, a.firstAt, now).lastInsertRowid,
      );
      created.push(attach);
      unitOf.set(a.id, unit);
      const d = s.record.disks[a.id];
      if (d) {
        d.attach = attach;
        d.unit = unit;
      }
    }
    for (const [id, d] of Object.entries(s.record.disks)) if (!unitOf.has(Number(id)) && d.unit >= 0) unitOf.set(Number(id), d.unit);
    const touchUnit = db.prepare('UPDATE disk_units SET last_at = ? WHERE unit_id = ?');
    for (const u of new Set(unitOf.values())) touchUnit.run(now, u);
    const hourRow = db.prepare(
      `INSERT INTO disk_io_hours (unit_id, hour, read_ops, read_bytes, read_ns, write_ops, write_bytes, write_ns, read_errors, write_errors, samples, busy_minutes, touch_minutes, idle_run_max, wakes, ms_per_read_p50, ms_per_read_max, read_mbps_max, write_mbps_max)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(unit_id, hour) DO UPDATE SET
         read_ops = read_ops + excluded.read_ops, read_bytes = read_bytes + excluded.read_bytes, read_ns = read_ns + excluded.read_ns,
         write_ops = write_ops + excluded.write_ops, write_bytes = write_bytes + excluded.write_bytes, write_ns = write_ns + excluded.write_ns,
         read_errors = read_errors + excluded.read_errors, write_errors = write_errors + excluded.write_errors,
         samples = samples + excluded.samples, busy_minutes = busy_minutes + excluded.busy_minutes, touch_minutes = touch_minutes + excluded.touch_minutes,
         idle_run_max = max(idle_run_max, excluded.idle_run_max), wakes = wakes + excluded.wakes,
         ms_per_read_p50 = COALESCE(excluded.ms_per_read_p50, ms_per_read_p50), ms_per_read_max = COALESCE(excluded.ms_per_read_max, ms_per_read_max),
         read_mbps_max = CASE WHEN excluded.read_mbps_max IS NULL THEN read_mbps_max ELSE max(COALESCE(read_mbps_max, 0), excluded.read_mbps_max) END,
         write_mbps_max = CASE WHEN excluded.write_mbps_max IS NULL THEN write_mbps_max ELSE max(COALESCE(write_mbps_max, 0), excluded.write_mbps_max) END`,
    );
    for (const h of s.hours) {
      const unit = unitOf.get(h.id);
      if (unit === undefined) continue;
      const m = h.sums;
      hourRow.run(unit, h.hour, m.read_ops, m.read_bytes, m.read_ns, m.write_ops, m.write_bytes, m.write_ns, m.read_errors, m.write_errors, h.samples, h.busy, h.touch, h.idleRun, h.wakes, h.p50, h.max, h.readMbps, h.writeMbps);
    }
    const event = db.prepare(
      `INSERT INTO disk_events (at, last_at, unit_id, attach_id, volume_id, kind, source, n, detail, fold) VALUES (?, ?, ?, ?, ?, 'io-error', 'counters', ?, ?, ?)
       ON CONFLICT(fold) DO UPDATE SET n = n + excluded.n, last_at = max(last_at, excluded.last_at)`,
    );
    for (const e of s.errors) {
      const d = s.record.disks[e.id];
      if (!d || d.attach < 0) continue;
      const vol = (db.prepare('SELECT volume_id FROM disk_attach WHERE id = ?').get(d.attach) as { volume_id: string | null } | undefined)?.volume_id ?? null;
      event.run(now, now, d.unit, d.attach, vol, e.read + e.write, JSON.stringify({ read: e.read, write: e.write }), `counters|io-error|${d.attach}||${Math.floor(now / 60_000)}`);
    }
    state.set(COUNTERS_KEY, s.record);
    return { created };
  });
}

// ---------------------------------------------------------------------------------------------------
// The sampler.

export interface Lane {
  run(cmd: string, args: string[], o: MacRunOptions): Promise<MacAnswer>;
  reap(): Promise<unknown>;
  stop(): void;
  stuckSince(): number | null;
}
export interface CountersDeps {
  db: Db;
  state: Store;
  roles: () => Map<string, DiskRole>;
  /** The facts reader of "Library disks — what they are" (one flight); null: could not find out. */
  facts: () => Promise<DiskFacts | null>;
  log: (m: string) => void;
  now?: () => number;
  lanes?: { counters: Lane; ask: Lane };
}

/** What State now reads of the counters (from memory and Core's own tables). */
export interface CountersNow {
  /** Null: running. A reason: `start…` threw. */
  notRunning: string | null;
  now: number;
  upMs: number;
  at: number | null;
  sampled: string[];
  notKnown: { since: number; why: string } | null;
  held: boolean;
  /** Time held since the last whole sample (not counted as "no sample"). */
  heldMs: number;
  hourRuns: number;
  hourMs: number;
  reattached: { label: string; n: number }[];
  knownBy: { serial: number; place: number; fresh: number };
  untied: number;
  sleepMin: number | null;
  stuckSince: number | null;
  waitingSince: number | null;
  newUnits24: number;
  attachedNow: number;
  /** Minutes an open row with no volume has been attached although the Mac answered about the volumes after it came. */
  notAsSuch: number | null;
  error: string | null;
}

const hhmm = (t: number) => `${new Date(t).toISOString().slice(11, 16)} UTC`;
const whyWords: Record<string, string> = {
  missing: 'the registry tool is not on this machine',
  cut: 'no answer within its limit',
  failed: 'the tool failed',
  'too-big': 'the answer was too long',
  stuck: 'the tool did not end after it was killed',
  shape: 'the answer was not in the expected form',
};

/** Labels of the disks attached now: roles first in the roles' order, then "other 1", "other 2"… */
function labelsOf(rows: { unit_id: number; volume_id: string | null }[], roles: Map<string, DiskRole>, db: Db): Map<number, string> {
  const out = new Map<number, string>();
  const order = [...roles.keys()];
  const withRole: { unit: number; label: string; i: number }[] = [];
  const others: number[] = [];
  for (const r of rows) {
    let vol = r.volume_id;
    // A row the Mac has not tied yet still has the role its drive had last time it was tied.
    if (!vol) vol = (db.prepare('SELECT volume_id FROM disk_attach WHERE unit_id = ? AND volume_id IS NOT NULL ORDER BY first_at DESC LIMIT 1').get(r.unit_id) as { volume_id: string } | undefined)?.volume_id ?? null;
    const role = vol ? roles.get(vol.toUpperCase()) : undefined;
    if (role) withRole.push({ unit: r.unit_id, label: role.label, i: order.indexOf(vol!.toUpperCase()) });
    else if (!others.includes(r.unit_id)) others.push(r.unit_id);
  }
  for (const w of withRole.sort((a, b) => a.i - b.i)) if (!out.has(w.unit)) out.set(w.unit, w.label);
  others.sort((a, b) => a - b).forEach((u, i) => out.set(u, `other ${i + 1}`));
  return out;
}

export class DiskCounters {
  private lanes: { counters: Lane; ask: Lane };
  private running = false;
  private started: number;
  private firstTickDone = false;
  private firstSampleDone = false;
  private firstHeldAt: number | null = null;
  private lastRunAt: number | null = null;
  private heldSince: number | null = null;
  private heldMs = 0;
  private notKnown: { since: number; why: string } | null = null;
  private lastPruneHour = -1;
  private runs: { at: number; ms: number }[] = [];
  /** Asks about a disk just attached, by attach row: when first asked, how many times. */
  private asks = new Map<number, { first: number; n: number }>();
  /** The last time a library disk left untied was asked about again (`askAgain`). */
  private lastAgainAt: number | null = null;
  /** For the report: the last whole sample, the last USB answer, the shapes of answers not in the expected form. */
  private lastSample: { at: number; ms: number; disks: DriverObject[]; skipped: number } | null = null;
  private lastUsb: { at: number; ms: number; outcome: RunOutcome; parse: UsbParse | null } | null = null;
  private usbAsked = 0;
  private shapes: { at: number; what: string; shape: string[] }[] = [];
  private bootRead: { boot: number | null; wake: number | null; wakeWhy: string | null } | null = null;
  private factsRuns = 0;
  private lastError: string | null = null;
  private clock: () => number;

  constructor(
    private d: CountersDeps,
    readonly notRunning: string | null = null,
  ) {
    this.clock = d.now ?? Date.now;
    this.started = this.clock();
    this.lanes = d.lanes ?? { counters: new MacLane('counters', d.state), ask: new MacLane('ask', d.state) };
  }

  /** `start…` threw: an instance that only says why, for State now. */
  static broken(why: string, d: CountersDeps): DiskCounters {
    return new DiskCounters({ ...d, lanes: { counters: idleLane, ask: idleLane } }, why);
  }

  stop(): void {
    this.lanes.counters.stop();
    this.lanes.ask.stop();
  }

  private record(): CountersRecord {
    return readRecord((k) => this.d.state.get(k));
  }

  private note(reader: string, outcome: RunOutcome, ms: number) {
    try {
      noteRun(this.d.db, reader, outcome, ms, this.clock());
    } catch {
      /* a cost row that cannot be written must not stop the read */
    }
  }

  private watching(): { watching: boolean; since: number | null } {
    try {
      return watchingNow((k) => this.d.state.get(k), this.clock());
    } catch {
      return { watching: false, since: null };
    }
  }

  /** Once an hour, at the start of a tick: rows past their time. Never a drive or an attach row. */
  prune(now = this.clock()): void {
    const h = hourOf(now);
    if (h === this.lastPruneHour) return;
    this.lastPruneHour = h;
    const db = this.d.db;
    db.prepare('DELETE FROM disk_io_hours WHERE hour < ?').run(h - 400 * 24);
    db.prepare("DELETE FROM disk_events WHERE source = 'counters' AND at < ?").run(now - 400 * DAY_MS);
    db.prepare("DELETE FROM disk_reader_hours WHERE reader IN ('counters', 'usb', 'boot', 'facts') AND hour < ?").run(h - 90 * 24);
  }

  private async readBoot(): Promise<{ boot: number | null; wake: number | null }> {
    const b = await this.lanes.ask.run(BOOT_CMD.cmd, BOOT_CMD.args, { limitMs: BOOT_CMD.limitMs, background: true });
    if (b.ok || b.why !== 'busy') this.note('boot', outcomeOf(b), b.ms);
    if (this.watching().watching) return { boot: b.ok ? parseBoot(b.stdout) : null, wake: null };
    const w = await this.lanes.ask.run(WAKE_CMD.cmd, WAKE_CMD.args, { limitMs: WAKE_CMD.limitMs, background: true });
    if (w.ok || w.why !== 'busy') this.note('boot', outcomeOf(w), w.ms);
    const boot = b.ok ? parseBoot(b.stdout) : null;
    const wake = w.ok ? parseBoot(w.stdout) : null;
    this.bootRead = { boot, wake, wakeWhy: w.ok ? (wake === null ? 'not in the expected form' : null) : `${w.why}${!w.ok && w.code !== undefined ? `, exit code ${w.code}` : ''}` };
    return { boot, wake };
  }

  /** One turn: a tick that comes while the last one runs returns at once (one run at a time). */
  async tick(): Promise<void> {
    if (this.running || this.notRunning) return;
    this.running = true;
    try {
      await this.turn();
    } finally {
      this.running = false;
    }
  }

  private async turn(): Promise<void> {
    const now0 = this.clock();
    try {
      this.prune(now0);
    } catch (err) {
      this.d.log(`Disk counters: old rows could not be dropped: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (heldByViewing(this.watching(), this.firstHeldAt, this.lastRunAt, now0)) {
      if (this.firstHeldAt === null) this.firstHeldAt = now0;
      if (this.heldSince === null) this.heldSince = now0;
      this.asks.clear(); // a held turn asks nothing later
      this.note('counters', 'held', 0);
      return;
    }
    if (!this.watching().watching) this.firstHeldAt = null;
    if (this.heldSince !== null) {
      this.heldMs += now0 - this.heldSince;
      this.heldSince = null;
    }
    // The first turn: a program the Core before left behind is ended (by its number and its command line together).
    let boot: { boot: number | null; wake: number | null } | null = null;
    if (!this.firstTickDone) {
      this.firstTickDone = true;
      await this.lanes.counters.reap();
      await this.lanes.ask.reap();
      boot = await this.readBoot();
    }
    this.lastRunAt = this.clock();
    const a = await this.lanes.counters.run(COUNTERS_CMD.cmd, COUNTERS_CMD.args, { limitMs: COUNTERS_CMD.limitMs, background: true });
    if (!a.ok && a.why === 'busy') return;
    this.runs.push({ at: this.clock(), ms: a.ms });
    this.runs = this.runs.filter((r) => this.clock() - r.at < HOUR_MS);
    if (!a.ok) {
      this.note('counters', outcomeOf(a), a.ms);
      this.notKnown ??= { since: this.clock(), why: a.why };
      if (this.notKnown.why !== a.why) this.notKnown = { since: this.notKnown.since, why: a.why };
      return;
    }
    const p = parseCounters(a.stdout);
    if (!p.ok) {
      this.note('counters', 'failed', a.ms);
      this.keepShape('counters', p.shape);
      this.notKnown ??= { since: this.clock(), why: 'shape' };
      return;
    }
    this.note('counters', 'whole', a.ms);
    // A disk the record does not know (or one still waiting): the USB question, and the Mac's start time with it.
    let rec = this.record();
    const anyNew = p.disks.some((o) => !rec.disks[o.id] || wentDown(rec.disks[o.id].totals, o.totals)) || Object.keys(rec.waiting).length > 0;
    let usb: UsbParse | null = null;
    let usbAsked = false;
    if (anyNew && !this.watching().watching) {
      const u = await this.lanes.ask.run(USB_CMD.cmd, USB_CMD.args, { limitMs: USB_CMD.limitMs, background: true });
      if (u.ok || u.why !== 'busy') {
        usbAsked = true;
        this.usbAsked++;
        const parsed = u.ok ? parseUsb(u.stdout) : null;
        const outcome: RunOutcome = u.ok ? (parsed?.ok ? 'whole' : 'failed') : outcomeOf(u);
        this.note('usb', outcome, u.ms);
        if (parsed && !parsed.ok) this.keepShape('usb', parsed.shape);
        usb = parsed?.ok ? parsed : null;
        this.lastUsb = { at: this.clock(), ms: u.ms, outcome, parse: parsed };
      }
      if (!boot && !this.watching().watching) boot = await this.readBoot();
    }
    // Re-read after the waits (rule 3): the facts reader may have written the record meanwhile.
    const now = this.clock();
    rec = this.record();
    const step = stepSample(rec, p.disks, now, { boot: boot?.boot ?? null, wake: boot?.wake ?? null, usb, usbAsked });
    let created: number[] = [];
    try {
      created = writeStep(this.d.db, this.d.state, step, now).created;
      this.lastError = null;
    } catch (err) {
      // Nothing of this sample was written (the record neither): the next one carries on from the last.
      this.lastError = err instanceof Error ? err.message : String(err);
      this.d.log(`Disk counters: a sample could not be saved: ${this.lastError}`);
      return;
    }
    this.notKnown = null;
    this.heldMs = 0;
    this.lastSample = { at: now, ms: a.ms, disks: p.disks, skipped: p.skipped };
    // The first sample after Core started finds every disk "new" (asleep ones too): it asks about none of them.
    if (this.firstSampleDone) for (const id of created) this.asks.set(id, { first: now, n: 0 });
    this.firstSampleDone = true;
    this.askFacts(now);
  }

  /**
   * A disk just attached: the facts reader is asked at that tick, the next, and five minutes after the first ask, each
   * only while its row is untied and some role's volume has no open row; then never again (the next report's asking
   * ties it). Not awaited: a 30-second answer must not cost a minute sample.
   */
  private askFacts(now: number): void {
    let due = this.askAgain(now);
    if (!this.asks.size && !due) return;
    let missingRole = false;
    try {
      const open = openAttach(this.d.db);
      const tied = new Set(open.map((r) => r.volume_id?.toUpperCase()).filter(Boolean));
      missingRole = [...this.d.roles().keys()].some((v) => !tied.has(v));
      for (const [id, a] of [...this.asks]) {
        const row = open.find((r) => r.id === id);
        if (!row || row.volume_id || now - a.first > 6 * 60_000 || a.n >= 3) {
          this.asks.delete(id);
          continue;
        }
        if (!missingRole) continue;
        if (a.n === 0 || a.n === 1 || (a.n === 2 && now - a.first >= 5 * 60_000)) {
          a.n++;
          due = true;
        }
      }
    } catch (err) {
      this.d.log(`Disk counters: the asks could not be read: ${err instanceof Error ? err.message : String(err)}`);
      if (!due) return;
    }
    if (due) void this.d.facts().catch((err) => this.d.log(`Disk counters: the Mac's answer about the volumes failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * A library disk attached for a while and still not tied to its volume: the Mac is asked again, at most every twenty
   * minutes, until it is. On Nov 23 the library copy's source disk was busy enough that the Mac's answer about its
   * volume did not come within its limit, and nothing asked again for about 19 hours (until the owner's next report).
   * Only a drive that could be a missing library disk counts (as for State now's mark), and never while somebody watches.
   */
  private askAgain(now: number): boolean {
    if (this.lastAgainAt !== null && now - this.lastAgainAt < ASK_AGAIN_MS) return false;
    if (this.watching().watching) return false;
    try {
      const roles = this.d.roles();
      if (!this.lateRows(now, this.record().factsAt, roles, ATTACHED_BEFORE_ASK_MS).length) return false;
    } catch (err) {
      this.d.log(`Disk counters: the disks not tied could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    this.lastAgainAt = now;
    return true;
  }

  /**
   * The open rows that could be a missing library disk and are not tied to a volume: not the Mac's own disk (not on
   * USB), not a drive last tied to a volume that is no library disk (or to a library disk that is here under another
   * drive). `minAgeMs` null: only rows the Mac was asked about since they came (State now's mark); otherwise rows
   * attached at least `minAgeMs`. Empty when every library disk's volume is tied.
   */
  private lateRows(now: number, factsAt: number | null, roles: Map<string, DiskRole>, minAgeMs: number | null): AttachRow[] {
    const db = this.d.db;
    const open = openAttach(db);
    const tiedVols = new Set(open.map((r) => r.volume_id?.toUpperCase()).filter(Boolean));
    if (![...roles.keys()].some((v) => !tiedVols.has(v))) return [];
    const busOf = db.prepare('SELECT bus FROM disk_units WHERE unit_id = ?');
    const lastVol = db.prepare('SELECT volume_id FROM disk_attach WHERE unit_id = ? AND volume_id IS NOT NULL ORDER BY first_at DESC, id DESC LIMIT 1');
    return open.filter((r) => {
      if (r.volume_id) return false;
      if (minAgeMs === null ? factsAt === null || r.first_at >= factsAt - 2 * 60_000 : now - r.first_at < minAgeMs) return false;
      if ((busOf.get(r.unit_id) as { bus: string } | undefined)?.bus === 'not-usb') return false;
      const vol = (lastVol.get(r.unit_id) as { volume_id: string } | undefined)?.volume_id?.toUpperCase();
      return !vol || (roles.has(vol) && !tiedVols.has(vol));
    });
  }

  private keepShape(what: string, shape: string[]) {
    this.shapes = [...this.shapes.filter((s) => s.what !== what), { at: this.clock(), what, shape: shape.slice(0, 40) }];
  }

  /** The facts reader's cost (it runs in its own flight, outside the lanes). */
  noteFactsRun(outcome: RunOutcome, ms: number): void {
    this.factsRuns++;
    this.note('facts', outcome, ms);
  }

  /**
   * Every answer of the facts reader (also the report's): an open attach row whose device names hold a fact's
   * device (or, for APFS, one of its stores) gets that volume. A fact older than the row is not used (device numbers
   * move). Nothing is ended or untied by an answer, and null is never given here.
   */
  noteFacts(f: DiskFacts): void {
    try {
      inTransaction(this.d.db, () => {
        const tie = this.d.db.prepare('UPDATE disk_attach SET volume_id = ?, name_key = ?, fs_type = ?, tied_at = ? WHERE id = ?');
        for (const row of openAttach(this.d.db)) {
          if (f.at < row.first_at) continue;
          const fact = f.disks.find((x) => [x.device, ...x.stores].some((dev) => !!dev && BSD.test(dev) && row.bsd_under.includes(` ${dev} `)));
          if (fact) tie.run(fact.volumeId.toUpperCase(), fact.volumeName ? key16(fact.volumeName) : null, fact.fsType, f.at, row.id);
        }
        const rec = this.record();
        rec.factsAt = Math.max(rec.factsAt ?? 0, f.at);
        if (f.diskSleepMinutes !== null) rec.sleepMin = f.diskSleepMinutes;
        this.d.state.set(COUNTERS_KEY, rec);
      });
    } catch (err) {
      this.d.log(`Disk counters: the Mac's answer about the volumes could not be saved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // State now and the report.

  now(): CountersNow {
    const now = this.clock();
    const base: CountersNow = {
      notRunning: this.notRunning,
      now,
      upMs: now - this.started,
      at: null,
      sampled: [],
      notKnown: this.notKnown,
      held: this.heldSince !== null,
      heldMs: this.heldMs + (this.heldSince !== null ? now - this.heldSince : 0),
      hourRuns: this.runs.filter((r) => now - r.at < HOUR_MS).length,
      hourMs: this.runs.filter((r) => now - r.at < HOUR_MS).reduce((s, r) => s + r.ms, 0),
      reattached: [],
      knownBy: { serial: 0, place: 0, fresh: 0 },
      untied: 0,
      sleepMin: null,
      stuckSince: [this.lanes.counters.stuckSince(), this.lanes.ask.stuckSince()].reduce<number | null>((a, b) => (b === null ? a : a === null ? b : Math.min(a, b)), null),
      waitingSince: null,
      newUnits24: 0,
      attachedNow: 0,
      notAsSuch: null,
      error: this.lastError,
    };
    if (this.notRunning) return base;
    try {
      const rec = this.record();
      const db = this.d.db;
      const roles = this.d.roles();
      const open = openAttach(db);
      const labels = labelsOf(open, roles, db);
      base.at = rec.at;
      base.sampled = [...new Set(labels.values())];
      base.sleepMin = rec.sleepMin;
      const waits = Object.values(rec.waiting).map((w) => w.since);
      base.waitingSince = waits.length ? Math.min(...waits) : null;
      base.attachedNow = open.length;
      base.untied = open.filter((r) => !r.volume_id).length;
      const units = db.prepare('SELECT u.tied_by, COUNT(*) AS n FROM disk_units u WHERE EXISTS (SELECT 1 FROM disk_attach a WHERE a.unit_id = u.unit_id AND a.ended_at IS NULL) GROUP BY u.tied_by').all() as { tied_by: string; n: number }[];
      for (const u of units) {
        if (u.tied_by === 'serial') base.knownBy.serial += u.n;
        else if (u.tied_by === 'place-and-size') base.knownBy.place += u.n;
        else base.knownBy.fresh += u.n;
      }
      base.newUnits24 = (db.prepare('SELECT COUNT(*) AS n FROM disk_units WHERE first_at >= ?').get(now - DAY_MS) as { n: number }).n;
      // Re-attached: a row that ended as gone in 24 hours and whose drive has a row after it.
      const re = db
        .prepare("SELECT a.unit_id, COUNT(*) AS n FROM disk_attach a WHERE a.ended_how = 'gone' AND a.ended_at >= ? AND EXISTS (SELECT 1 FROM disk_attach b WHERE b.unit_id = a.unit_id AND b.first_at >= a.first_at AND b.id <> a.id) GROUP BY a.unit_id")
        .all(now - DAY_MS) as { unit_id: number; n: number }[];
      base.reattached = re.map((r) => ({ label: labels.get(r.unit_id) ?? 'a disk not attached now', n: r.n }));
      // Only a drive that could be the missing library disk: the Mac's own disk (not on USB) is never tied for its
      // whole life, and a drive last tied to a volume that is no library disk (or to a library disk that is here
      // under another drive) is some other disk. Counting them named the wrong disk with the internal disk's age.
      // And only once the Mac answered about the volumes after the drive came.
      const late = this.lateRows(now, rec.factsAt, roles, null);
      if (late.length) base.notAsSuch = Math.round((now - Math.min(...late.map((r) => r.first_at))) / 60_000);
    } catch (err) {
      base.error = err instanceof Error ? err.message : String(err);
    }
    return base;
  }

  /** The report's "the kernel's counters as read": figures and device numbers only. */
  countersSection(): string {
    if (this.notRunning) return `(not running: ${this.notRunning})`;
    const db = this.d.db;
    const now = this.clock();
    const out: string[] = [];
    const cost = (reader: string, fromHour: number) =>
      db.prepare('SELECT COALESCE(SUM(runs),0) AS runs, COALESCE(SUM(whole),0) AS whole, COALESCE(SUM(cut),0) AS cut, COALESCE(SUM(failed),0) AS failed, COALESCE(SUM(missing),0) AS missing, COALESCE(SUM(held),0) AS held, COALESCE(SUM(ms_sum),0) AS ms, COALESCE(MAX(ms_max),0) AS max FROM disk_reader_hours WHERE reader = ? AND hour >= ?').get(reader, fromHour) as Record<string, number>;
    const h1 = cost('counters', hourOf(now) - 1);
    const h24 = cost('counters', hourOf(now) - 24);
    const last = this.lastSample;
    out.push(
      `the tool: taskpolicy -b ${COUNTERS_CMD.cmd} ${COUNTERS_CMD.args.join(' ')} · ${last ? `the last whole sample ${new Date(last.at).toISOString().slice(11, 19)} UTC, ${last.ms} ms` : 'no whole sample since CineHarbor started'} · this hour and the one before: ${h1.runs} runs, ${h1.whole} whole, ${h1.cut} cut, ${h1.failed} failed, ${h1.missing} missing, ${h1.held} held; ${(h1.ms / 1000).toFixed(1)} s in all, longest ${(h1.max / 1000).toFixed(2)} s · last 24 hours: ${h24.runs} runs, ${h24.whole} whole, ${h24.cut} cut, ${h24.held} held`,
    );
    const rec = this.record();
    const roles = this.d.roles();
    const open = openAttach(db);
    const labels = labelsOf(open, roles, db);
    const gb = (b: number | null) => (b === null ? '-' : `${(b / 1e9).toFixed(1)} GB`);
    const tb = (b: number | null) => (b === null ? 'size not printed' : b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${Math.round(b / 1e9)} GB`);
    const sec = (ns: number | null) => (ns === null ? '-' : `${Math.round(ns / 1e9)} s`);
    const n = (x: number | null) => (x === null ? '-' : String(x));
    const hex = (x: number | null) => (x === null ? '-' : `0x${x.toString(16).padStart(8, '0')}`);
    let full = 0;
    const sampleDisks = last?.disks ?? [];
    for (const o of sampleDisks) {
      const d = rec.disks[o.id];
      const row = d ? (db.prepare('SELECT * FROM disk_attach WHERE id = ?').get(d.attach) as AttachRow | undefined) : undefined;
      const unit = row ? (db.prepare('SELECT * FROM disk_units WHERE unit_id = ?').get(row.unit_id) as { bus: string; location: number | null; hub: number | null } | undefined) : undefined;
      const label = row ? labels.get(row.unit_id) ?? 'other' : 'waiting to be known';
      const t = o.totals;
      if (t.every((v) => v !== null)) full++;
      const place = !unit ? 'connection not known yet' : unit.bus === 'usb' ? `on USB at ${hex(unit.location)}, ${unit.hub === null ? 'no hub' : `behind the hub at ${hex(unit.hub)}`}` : unit.bus === 'not-usb' ? 'not on USB' : 'connection not known';
      out.push(
        `${label}: ${o.bsd} (under it ${o.under.filter((x) => x !== o.bsd).join(' ') || 'nothing'}) · ${place} · ${tb(o.size)} · reads ${n(t[RO])}, ${gb(t[RB])}, ${sec(t[RT])} · writes ${n(t[WO])}, ${gb(t[WB])}, ${sec(t[WT])} · errors ${n(t[RE])} read, ${n(t[WE])} write · retries ${n(t[8])}, ${n(t[9])} · latency ${sec(t[4])}, ${sec(t[5])}${row ? ` · this driver object since ${new Date(row.first_at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`,
      );
    }
    out.push(`counters printed: all twelve for ${full} of ${sampleDisks.length} disks${last?.skipped ? `; objects without an id or counters: ${last.skipped}` : ''}`);
    const u = this.lastUsb;
    out.push(`the USB question (asked ${this.usbAsked} times since CineHarbor started${u ? `; the last ${new Date(u.at).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${u.outcome}, ${u.ms} ms` : ''}):`);
    if (u?.parse?.ok) {
      for (const o of sampleDisks) {
        const d = rec.disks[o.id];
        const row = d ? (db.prepare('SELECT unit_id FROM disk_attach WHERE id = ?').get(d.attach) as { unit_id: number } | undefined) : undefined;
        const label = row ? labels.get(row.unit_id) ?? 'other' : 'waiting to be known';
        const x = usbOf(u.parse, o.id);
        if (x.bus !== 'usb') {
          out.push(`  ${label}: not below any USB device`);
          continue;
        }
        const dev = u.parse.devices.find((v) => v.drivers.includes(o.id));
        out.push(
          `  ${label}: place ${hex(x.location)} · ${x.hub === null ? 'no hub' : `behind the hub at ${hex(x.hub)}`} · ${dev?.serialKey ? (x.serialShared ? 'a serial is printed, ANOTHER DISK PRINTS THE SAME' : 'a serial is printed, no other disk prints the same') : 'no serial printed'} · ${x.productKeys.length} product string(s) · "SMART Capable" ${x.smart ? 'printed true' : 'not printed'} · keys: ${x.keys.join(', ') || 'none'}`,
        );
      }
    } else out.push('  no whole answer since CineHarbor started');
    const b = this.bootRead;
    out.push(`the Mac started ${rec.boot !== null ? `${new Date(rec.boot).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'not known'} · woke: ${b?.wake ? `${new Date(b.wake).toISOString().slice(0, 19).replace('T', ' ')} UTC` : `could not be read (kern.waketime: ${b?.wakeWhy ?? 'not asked yet'})`}`);
    out.push(`the Mac's disk sleep: ${rec.sleepMin === null ? 'not known' : rec.sleepMin === 0 ? 'never' : `${rec.sleepMin} minutes`} (from "Library disks — what they are"${rec.factsAt ? `, read ${new Date(rec.factsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ', not read yet'}; asked ${this.factsRuns} times since CineHarbor started)`);
    out.push(`answers not in the expected form: ${this.shapes.length ? '' : 'none'}`.trimEnd());
    for (const s of this.shapes) out.push(`  ${s.what} (${new Date(s.at).toISOString().slice(0, 16).replace('T', ' ')} UTC):`, ...s.shape.map((l) => `    ${l}`));
    return out.join('\n');
  }

  /** The report's "attach history and hourly sums": per disk by role, figures only. */
  historySection(): string {
    if (this.notRunning) return `(not running: ${this.notRunning})`;
    const db = this.d.db;
    const now = this.clock();
    const roles = this.d.roles();
    const out: string[] = [];
    const units = db.prepare('SELECT unit_id, tied_by, first_at FROM disk_units ORDER BY unit_id').all() as { unit_id: number; tied_by: string; first_at: number }[];
    const by = (k: string) => units.filter((u) => u.tied_by === k).length;
    const days = (db.prepare('SELECT COUNT(DISTINCT hour / 24) AS n FROM disk_io_hours').get() as { n: number }).n;
    out.push(`drives: ${units.length} (known by: serial ${by('serial')}, place and size ${by('place-and-size')}, new ${by('new')}); new in 7 days: ${units.filter((u) => u.first_at >= now - 7 * DAY_MS).length}; days with samples: ${days}`);
    // Every drive with a row: those attached now first, then the others by their last row.
    const latest = db.prepare('SELECT a.* FROM disk_attach a WHERE a.id = (SELECT b.id FROM disk_attach b WHERE b.unit_id = a.unit_id ORDER BY b.first_at DESC, b.id DESC LIMIT 1) ORDER BY a.ended_at IS NOT NULL, a.first_at').all() as unknown as AttachRow[];
    const labels = labelsOf(latest, roles, db);
    const t = (x: number) => new Date(x).toISOString().slice(0, 16).replace('T', ' ');
    const short = (x: number, ref: number) => (t(x).slice(0, 10) === t(ref).slice(0, 10) ? t(x).slice(11) : t(x));
    for (const row of latest) {
      const label = labels.get(row.unit_id) ?? 'other';
      const before = db.prepare('SELECT * FROM disk_attach WHERE unit_id = ? AND id <> ? ORDER BY first_at DESC LIMIT 2').all(row.unit_id, row.id) as unknown as AttachRow[];
      const how = (r: AttachRow) => (r.ended_how === 'mac-restart' ? 'ended by a restart of the Mac' : `gone (missed by the sample at ${r.ended_at ? short(r.ended_at, r.last_at) : '?'})`);
      out.push(
        [
          `${label}: ${row.ended_at === null ? 'attached' : `not attached (${how(row)})`}, seen first ${t(row.first_at)} UTC as ${row.bsd}${row.volume_id ? ` (which volume: known since ${row.tied_at ? short(row.tied_at, row.first_at) : '?'})` : ' (which volume: not known)'}`,
          ...before.map((b) => `before that: seen ${t(b.first_at)} → ${short(b.last_at, b.first_at)}, ${how(b)}`),
        ].join(' · '),
      );
    }
    out.push('the last 24 hours, by the hour (UTC): read GB · written GB · ms per read median/worst · best read MB/s · best write MB/s · minutes busy/touched/sampled · longest still run (min) · wake-ups · errors read/write');
    const rows = db.prepare('SELECT * FROM disk_io_hours WHERE hour >= ? ORDER BY hour, unit_id').all(hourOf(now) - 23) as Record<string, number | null>[];
    const f1 = (x: number | null) => (x === null ? '-' : x.toFixed(1));
    const f0 = (x: number | null) => (x === null ? '-' : String(Math.round(x)));
    for (const r of rows) {
      const label = (labels.get(r.unit_id as number) ?? 'other').padEnd(18);
      out.push(
        `  ${label} ${new Date((r.hour as number) * HOUR_MS).toISOString().slice(11, 16)}  ${((r.read_bytes as number) / 1e9).toFixed(1)} · ${((r.write_bytes as number) / 1e9).toFixed(1)} · ${f1(r.ms_per_read_p50)}/${f1(r.ms_per_read_max)} · ${f0(r.read_mbps_max)} · ${f0(r.write_mbps_max)} · ${r.busy_minutes}/${r.touch_minutes}/${r.samples} · ${r.idle_run_max} · ${r.wakes} · ${r.read_errors}/${r.write_errors}`,
      );
    }
    if (!rows.length) out.push('  (no hour sampled)');
    return out.join('\n');
  }
}

const idleLane: Lane = { run: async () => ({ ok: false, why: 'busy', ms: 0 }), reap: async () => 'none', stop: () => {}, stuckSince: () => null };

/** The counters' instance while Core runs on a Mac (null in tests and elsewhere). */
export const diskCounters: { instance: DiskCounters | null } = { instance: null };

/**
 * Starts the sampler: synchronous, never awaited by `index.ts`. A throw (a table missing, a locked database) is logged
 * once and gives back a stop that does nothing; State now then says "not running (<why>)".
 */
export function startDiskCounters(d: CountersDeps): () => void {
  try {
    d.db.prepare('SELECT 1 FROM disk_attach LIMIT 1').get();
    d.db.prepare('SELECT 1 FROM disk_io_hours LIMIT 1').get();
    const c = new DiskCounters(d);
    diskCounters.instance = c;
    const timer = setInterval(() => void c.tick().catch((err) => d.log(`Disk counters: a turn failed: ${err instanceof Error ? err.message : String(err)}`)), TICK_MS);
    timer.unref();
    return () => {
      clearInterval(timer);
      c.stop();
    };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    d.log(`Disk counters could not start: ${why}`);
    diskCounters.instance = DiskCounters.broken(why.slice(0, 160), d);
    return () => {};
  }
}

/** The State now line: from memory and Core's own tables; with no instance (not a Mac, tests) "not running (not a Mac)". */
export function countersLine(c: CountersNow | undefined): { machine: string; state: string; since?: string; detail?: string; broken: string[] } {
  const machine = 'Disk health: counters';
  if (!c) return { machine, state: 'not running (not a Mac)', broken: [] };
  if (c.notRunning) return { machine, state: `not running (${c.notRunning})`, broken: [`not running (${c.notRunning})`] };
  const broken: string[] = [];
  const up = c.upMs >= 5 * 60_000;
  const lastWhole = Math.max(c.at ?? 0, c.now - c.upMs);
  const without = Math.round((c.now - lastWhole - c.heldMs) / 60_000);
  if (up && !c.held && without >= 10) broken.push(`no sample for ${without} minutes (${c.notKnown ? whyWords[c.notKnown.why] ?? c.notKnown.why : c.error ? `could not be saved: ${c.error.slice(0, 80)}` : 'no turn ran'})`);
  if (up && c.hourMs > 60_000) broken.push(`the counters cost ${Math.round(c.hourMs / 1000)} s in the last hour`);
  if (c.stuckSince !== null && c.now - c.stuckSince > 2 * 60_000) broken.push(`a reader's program has not ended ${Math.round((c.now - c.stuckSince) / 60_000)} minutes after it was killed`);
  if (up && c.waitingSince !== null && c.now - c.waitingSince > 15 * 60_000) broken.push(`a disk attached for ${Math.round((c.now - c.waitingSince) / 60_000)} minutes is still not asked about`);
  if (up && c.newUnits24 > c.attachedNow && c.attachedNow > 0) broken.push(`${c.newUnits24} new drives in 24 hours for ${c.attachedNow} disks`);
  if (up && c.notAsSuch !== null) broken.push(`a disk of the library has been attached for ${c.notAsSuch} minutes and is not known as such`);
  const state = c.held
    ? `held: somebody is watching (last sample ${c.at ? hhmm(c.at) : 'none yet'})`
    : c.notKnown
      ? `not known since ${hhmm(c.notKnown.since)} (${whyWords[c.notKnown.why] ?? c.notKnown.why})`
      : c.at
        ? `${c.sampled.length} disk(s) sampled at ${hhmm(c.at)} (${c.sampled.join(', ') || 'none'})`
        : 'no sample yet';
  const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  const detail = [
    `${c.hourRuns} samples, ${(c.hourMs / 1000).toFixed(1)} s in the last hour`,
    `re-attached in 24 hours: ${c.reattached.length ? c.reattached.map((r) => `${r.label} ${times(r.n)}`).join(', ') : 'none'}`,
    `known by: serial ${c.knownBy.serial}, place and size ${c.knownBy.place}, new ${c.knownBy.fresh}`,
    `rows not tied to a volume: ${c.untied}`,
    `disk sleep ${c.sleepMin === null ? 'not known' : c.sleepMin === 0 ? 'never' : `${c.sleepMin} min`}`,
  ].join('; ');
  return { machine, state, ...(c.notKnown ? { since: new Date(c.notKnown.since).toISOString() } : {}), detail, broken };
}
