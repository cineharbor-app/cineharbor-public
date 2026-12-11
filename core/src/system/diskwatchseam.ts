/**
 * Disk health, step 1 ("measure first"): what its two halves share, and nothing else. The tables; the one way a
 * program of the Mac is started (a time limit in whole milliseconds, a kill that is waited for, one run at a time,
 * background priority, no shell); whether somebody is watching; which disk a device name, a volume name, a USB place
 * or a product was at a given moment; each disk's role; what the readers cost.
 *
 * Everything here reads the Mac's own records or Core's own database. Nothing here reads, lists, stats or writes
 * anything on a library disk.
 *
 * Both halves of the build added this file byte for byte. A change is made in both, or by whoever merges them.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Db } from '../db.ts';

// ---------------------------------------------------------------------------------------------------
// The tables (one entry of MIGRATIONS in db.ts). Times are milliseconds since 1970; an hour is that / 3,600,000.
// "IF NOT EXISTS": a database that already has them (a version rolled back and installed again, entries of the list
// merged in another order) starts all the same.

export const DISK_WATCH_DDL = `
CREATE TABLE IF NOT EXISTS disk_units (              -- the hardware: one row per drive, kept across re-attaches (written by the counters)
  unit_id INTEGER PRIMARY KEY,
  serial_key TEXT,                     -- key16 of the serial the registry prints for its USB device; null: none printed, or another attached disk prints the same
  location INTEGER,                    -- its USB device's locationID when last attached (null: not on USB, or not read)
  size INTEGER,                        -- bytes of the whole disk
  product_keys TEXT NOT NULL DEFAULT ' ',  -- ' key16 key16 ': the product strings the registry prints for it (a log line may name a disk by one); never printed
  bus TEXT NOT NULL,                   -- usb | not-usb | unknown
  hub INTEGER,                         -- the locationID of the hub it hangs behind (null: none, or not read)
  tied_by TEXT NOT NULL,               -- serial | place-and-size | new
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS disk_attach (             -- one row per life of a driver object (written by the counters)
  id INTEGER PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES disk_units(unit_id),
  entry_id INTEGER NOT NULL,           -- the registry's id of the driver object
  bsd TEXT NOT NULL,                   -- the whole disk's device name then ('disk8')
  bsd_under TEXT NOT NULL,             -- ' disk8 disk8s1 disk8s2 ': every device name seen under the driver object while it was attached (grows, never shrinks)
  location INTEGER,                    -- the USB locationID then
  volume_id TEXT,                      -- the volume's id in capitals, once the Mac said it (null: not known)
  name_key TEXT,                       -- key16 of the volume's own name (the file system's lines name a volume); null: not known
  fs_type TEXT,                        -- the volume's file system as the Mac said it ('hfs', 'apfs', ...); null: not known
  tied_at INTEGER,                     -- when volume_id, name_key and fs_type were last written
  seen_after INTEGER,                  -- the sample before first_at: the disk came some time after it (null: no sample before)
  first_at INTEGER NOT NULL,           -- the first sample that saw it
  last_at INTEGER NOT NULL,            -- the last sample that saw it
  ended_at INTEGER,                    -- the first sample that no longer saw it (null: attached)
  ended_how TEXT                       -- gone | mac-restart
);
CREATE INDEX IF NOT EXISTS disk_attach_unit ON disk_attach (unit_id, first_at);
CREATE INDEX IF NOT EXISTS disk_attach_open ON disk_attach (ended_at);
CREATE TABLE IF NOT EXISTS disk_io_hours (           -- the trend: one row per drive and hour in which it was sampled (written by the counters; kept 400 days)
  unit_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  read_ops INTEGER NOT NULL DEFAULT 0,
  read_bytes INTEGER NOT NULL DEFAULT 0,
  read_ns INTEGER NOT NULL DEFAULT 0,
  write_ops INTEGER NOT NULL DEFAULT 0,
  write_bytes INTEGER NOT NULL DEFAULT 0,
  write_ns INTEGER NOT NULL DEFAULT 0,
  read_errors INTEGER NOT NULL DEFAULT 0,
  write_errors INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0,        -- minute samples: 45 to 150 seconds after the sample before, the same driver object
  busy_minutes INTEGER NOT NULL DEFAULT 0,   -- of them with more than 10 transfers
  touch_minutes INTEGER NOT NULL DEFAULT 0,  -- of them with 1 to 10 transfers (a disk that should be asleep and is poked)
  idle_run_max INTEGER NOT NULL DEFAULT 0,   -- the longest run of minute samples with no transfer that ended in this hour
  wakes INTEGER NOT NULL DEFAULT 0,          -- first busy minutes after standing still longer than the Mac's disk sleep time
  ms_per_read_p50 REAL,                      -- over this hour's busy minutes with 50 reads or more (a wake-up minute left out)
  ms_per_read_max REAL,
  read_mbps_max REAL,                        -- the best minute of large reads (256 KiB a read or more)
  write_mbps_max REAL,
  PRIMARY KEY (unit_id, hour)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS disk_events (             -- every sign, with what is known of it (the log watch writes source 'log', the counters 'counters'; kept 400 days)
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,                 -- the first of the lines folded into this row
  last_at INTEGER NOT NULL,            -- the last of them
  unit_id INTEGER,                     -- null: tied to no disk
  attach_id INTEGER,
  volume_id TEXT,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,                -- log | counters
  n INTEGER NOT NULL DEFAULT 1,        -- how many lines (or counted errors) are folded in
  detail TEXT,                         -- JSON of numbers and fixed words; never a name
  counted INTEGER,                     -- null: not judged (step 1 judges only the two certain signs); 1: told; 0: not, see why_not
  why_not TEXT,                        -- with-drop | not-watched | disk-not-known
  judged_at INTEGER,
  fold TEXT NOT NULL                   -- '<source>|<kind>|<attach id, or the device, or ->|<detail key>|<minute>': repeats within a minute are one row
);
CREATE UNIQUE INDEX IF NOT EXISTS disk_events_fold ON disk_events (fold);
CREATE INDEX IF NOT EXISTS disk_events_unit ON disk_events (unit_id, at);
CREATE INDEX IF NOT EXISTS disk_events_kind ON disk_events (kind, at);
CREATE TABLE IF NOT EXISTS disk_told (               -- the two certain signs: what the owner is shown and was sent, once per volume and sign (written by the log watch)
  volume_id TEXT NOT NULL,             -- the volume the sign was tied to, in capitals (a role is found by it; a structure sign ends with its volume)
  class TEXT NOT NULL,                 -- surface (a media error line) | structure (the file system's damage line)
  unit_id INTEGER,                     -- the drive, when the counters know it (a surface sign outlives an erase through it); null: not known
  other_volume TEXT,                   -- structure only: the second watched volume of the same name, when the line could not say which (the line names both)
  first_at INTEGER NOT NULL,           -- the counted events since the line was last shown anew: the first,
  last_at INTEGER NOT NULL,            --   the last,
  n INTEGER NOT NULL,                  --   and how many
  shown_from INTEGER NOT NULL,         -- when Home began to show the line this time
  seen_at INTEGER,                     -- the owner's "I saw it" (null: not yet)
  telegram TEXT NOT NULL,              -- owed | sending | sent | off | gave-up
  telegram_at INTEGER,                 -- when that last changed
  telegram_tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (volume_id, class)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS disk_log_polls (          -- one row per try to read a stretch of the Mac's log (written by the log watch; kept 3 days)
  id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  from_at INTEGER NOT NULL,            -- the stretch asked for
  to_at INTEGER NOT NULL,
  outcome TEXT NOT NULL,               -- whole | cut | failed | missing | too-big | stuck
  ms INTEGER NOT NULL,
  lines INTEGER NOT NULL DEFAULT 0,    -- log lines in the answer
  fresh INTEGER NOT NULL DEFAULT 0,    -- of them not seen by the poll before
  late INTEGER NOT NULL DEFAULT 0,     -- of the fresh ones, stamped before the stretch read before this one ended (the log made them readable late)
  outside INTEGER NOT NULL DEFAULT 0,  -- lines stamped outside the stretch asked for by more than 2 s
  senders TEXT,                        -- a whole poll: JSON, its fresh lines by sender ({"HFS":3,"other":1}; a sender not like ^[A-Za-z0-9_.]{2,40}$ is 'other')
  exit_code INTEGER,
  said TEXT                            -- a failed poll: the tool's first line, masked, 200 letters at most
);
CREATE INDEX IF NOT EXISTS disk_log_polls_at ON disk_log_polls (started_at);
CREATE TABLE IF NOT EXISTS disk_log_shapes (         -- lines that fit no row of the classifier, by their masked shape (written by the log watch; kept 30 days after the last)
  sender TEXT NOT NULL,
  shape TEXT NOT NULL,
  n INTEGER NOT NULL,
  tied INTEGER NOT NULL DEFAULT 0,     -- how many of them named a device of an attached disk
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (sender, shape)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS disk_reader_hours (       -- what the readers of the Mac's records cost, per hour (each reader writes its own rows; kept 90 days)
  reader TEXT NOT NULL,                -- counters | usb | boot | facts | log | log-old | log-reach
  hour INTEGER NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  whole INTEGER NOT NULL DEFAULT 0,
  cut INTEGER NOT NULL DEFAULT 0,      -- ended by its time limit, too long an answer, or a child that did not die
  failed INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0,  -- the tool is not on this machine
  held INTEGER NOT NULL DEFAULT 0,     -- not run: somebody was watching
  ms_sum INTEGER NOT NULL DEFAULT 0,
  ms_max INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (reader, hour)
) WITHOUT ROWID;
`;

/** The state store's records of step 1, each with its one writer. */
export const COUNTERS_KEY = 'health.counters'; // the counters: the last sample (its time is `at`)
export const LOG_CURSOR_KEY = 'health.logCursor'; // the log watch: how far the log was read whole

/** A stored name is never the name: the first 16 hex digits of its SHA-256. */
export const key16 = (s: string): string => createHash('sha256').update(s.normalize('NFC')).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------------------------------
// Starting a program of the Mac.

export type MacWhy = 'missing' | 'cut' | 'failed' | 'too-big' | 'stuck' | 'busy';
/**
 * A program's answer, or why there is none. `missing`: not on this machine. `cut`: killed at its time limit. `too-big`:
 * killed for an answer past its size limit. `failed`: it ended with an exit code. `stuck`: killed and still not gone
 * five seconds later. `busy`: this lane's last program has not ended. None of these is ever an empty answer.
 */
export type MacAnswer = { ok: true; stdout: string; ms: number } | { ok: false; why: MacWhy; ms: number; code?: number; said?: string };
export interface MacRunOptions {
  limitMs: number;
  /** Started under `taskpolicy -b`: the Mac's background priority (its efficiency cores, low disk priority). */
  background?: boolean;
  maxBytes?: number;
}

/** Where the Mac keeps `ioreg`, `log`, `sysctl`, `taskpolicy` and `ps`, whatever Core's own PATH is. */
export const MAC_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
/** After the kill at the limit, how long the end is waited for before the read is given up as `stuck`. */
export const STUCK_AFTER_MS = 5_000;

/** The program and the arguments really started. */
export function macArgv(cmd: string, args: string[], background: boolean): [string, string[]] {
  return background ? ['taskpolicy', ['-b', cmd, ...args]] : [cmd, args];
}

/**
 * The options handed to the child process. The limit is a whole number of milliseconds (Node refuses a fraction
 * before it starts anything: a release of Nov 22 failed on exactly that), the kill is one nothing ignores, and
 * there is no shell.
 */
export function macOptions(o: MacRunOptions) {
  return {
    timeout: Math.max(1, Math.round(o.limitMs)),
    killSignal: 'SIGKILL' as const,
    maxBuffer: Math.max(1, Math.round(o.maxBytes ?? 16 * 1024 * 1024)),
    shell: false as const,
    windowsHide: true,
    env: { ...process.env, PATH: MAC_PATH },
  };
}

/** A tool's own words for the report: its first line, what stands between quotes left out, 200 letters at most. */
export function maskSaid(text: string): string {
  const first = text.split('\n').find((l) => l.trim()) ?? '';
  return first.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '…').replace(/\s+/g, ' ').trim().slice(0, 200);
}

type LaneStore = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type LaneRecord = { pid: number; at: number; cmd: string };

/**
 * One lane: at most one program of it runs at a time. A program is killed at its limit and its end is waited for;
 * one that does not end is said as `stuck`, and nothing else starts in this lane until it has. With a store, the
 * running program is written down, so that the Core after this one can end a program this one left behind
 * (`reap`): never by a number alone, only when its command line is the one written down.
 */
export class MacLane {
  private child: ChildProcess | null = null;
  private stuckAt: number | null = null;
  constructor(
    readonly name: string,
    private store?: LaneStore,
    private now: () => number = Date.now,
  ) {}

  private get key(): string {
    return `health.child.${this.name}`;
  }
  /** A program of this lane has not ended yet. */
  busy(): boolean {
    return this.child !== null;
  }
  /** Since when a killed program has not ended (null: none). */
  stuckSince(): number | null {
    return this.child ? this.stuckAt : null;
  }

  run(cmd: string, args: string[], o: MacRunOptions): Promise<MacAnswer> {
    if (this.child) return Promise.resolve({ ok: false, why: 'busy', ms: 0 });
    const t0 = this.now();
    const [file, argv] = macArgv(cmd, args, !!o.background);
    const options = macOptions(o);
    return new Promise<MacAnswer>((resolve) => {
      let guard: NodeJS.Timeout | undefined;
      let done = false;
      const finish = (a: MacAnswer) => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        resolve(a);
      };
      let child: ChildProcess;
      try {
        child = execFile(file, argv, options, (err, stdout, stderr) => {
          if (this.child === child) {
            this.child = null;
            this.stuckAt = null;
            this.note(null);
          }
          const ms = this.now() - t0;
          if (!err) return finish({ ok: true, stdout: String(stdout), ms });
          const e = err as { code?: string | number | null; killed?: boolean; signal?: string | null };
          if (e.code === 'ENOENT') return finish({ ok: false, why: 'missing', ms });
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return finish({ ok: false, why: 'too-big', ms });
          if (e.killed || e.signal) return finish({ ok: false, why: 'cut', ms });
          const code = typeof e.code === 'number' ? e.code : undefined;
          // taskpolicy's own exit code when the program it was to start is not there.
          if (o.background && code === 66) return finish({ ok: false, why: 'missing', ms, code });
          finish({ ok: false, why: 'failed', ms, ...(code === undefined ? {} : { code }), said: maskSaid(String(stderr)) });
        });
      } catch (err) {
        // Node refused the options or the arguments: nothing was started.
        return finish({ ok: false, why: 'failed', ms: 0, said: maskSaid(err instanceof Error ? err.message : String(err)) });
      }
      this.child = child;
      if (child.pid) this.note({ pid: child.pid, at: t0, cmd: [cmd, ...args].join(' ').slice(0, 300) });
      guard = setTimeout(() => {
        this.stuckAt = this.now();
        finish({ ok: false, why: 'stuck', ms: this.now() - t0 });
      }, options.timeout + STUCK_AFTER_MS);
      guard.unref?.();
    });
  }

  /** Core is ending: the program that runs is killed (it would outlive its limit otherwise: the limit is Core's). */
  stop(): void {
    try {
      this.child?.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }

  /**
   * At Core's start: a program the Core before left running is killed, when the process with its number still has
   * the command line written down. 'not-ours': the number is another program's now. Could not find out: not killed.
   */
  async reap(): Promise<'none' | 'gone' | 'killed' | 'not-ours'> {
    let rec: LaneRecord | null = null;
    try {
      rec = this.store?.get<LaneRecord>(this.key) ?? null;
    } catch {
      return 'none';
    }
    if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 1 || typeof rec.cmd !== 'string' || rec.cmd.length < 4) {
      if (rec) this.note(null);
      return 'none';
    }
    const said = await new MacLane(`${this.name}.ps`).run('ps', ['-ww', '-o', 'command=', '-p', String(rec.pid)], { limitMs: 5_000 });
    let out: 'gone' | 'killed' | 'not-ours' = 'gone';
    if (said.ok && said.stdout.trim()) {
      if (said.stdout.includes(rec.cmd.slice(0, 120))) {
        try {
          process.kill(rec.pid, 'SIGKILL');
          out = 'killed';
        } catch {
          out = 'gone';
        }
      } else out = 'not-ours';
    }
    this.note(null);
    return out;
  }

  private note(rec: LaneRecord | null): void {
    try {
      this.store?.set(this.key, rec);
    } catch {
      /* a store that cannot be written must not stop the read */
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Somebody is watching: the readers of the Mac's records do not run (until a week of their measured times says they may).

/** After this long of one viewing a reader runs again, once in `VIEWING_SPARSE_MS` (viewing mode's own ceiling for held jobs). */
export const VIEWING_CEILING_MS = 6 * 3_600_000;
export const VIEWING_SPARSE_MS = 30 * 60_000;

/**
 * Whether somebody watches, as viewing mode's own round last saw it (`viewing.state`; Plex is never asked here).
 * With viewing mode switched off in Settings the record is never `on`: then a look of the last two minutes that
 * saw something playing counts.
 */
export function watchingNow(get: <T>(key: string) => T | null, now: number = Date.now()): { watching: boolean; since: number | null } {
  const v = get<{ on?: boolean; since?: number | null; read?: { at?: number; seen?: string } | null }>('viewing.state');
  if (v?.on) return { watching: true, since: typeof v.since === 'number' ? v.since : null };
  const at = v?.read?.at;
  return { watching: typeof at === 'number' && now - at < 2 * 60_000 && v?.read?.seen === 'playing', since: null };
}

/**
 * A reader's turn is skipped. `firstHeldAt`: when this reader first skipped a turn in this viewing (its own memory;
 * used when the record carries no start). `lastRunAt`: its last run.
 */
export function heldByViewing(w: { watching: boolean; since: number | null }, firstHeldAt: number | null, lastRunAt: number | null, now: number): boolean {
  if (!w.watching) return false;
  const since = Math.min(w.since ?? Infinity, firstHeldAt ?? Infinity, now);
  if (now - since < VIEWING_CEILING_MS) return true;
  return lastRunAt !== null && now - lastRunAt < VIEWING_SPARSE_MS;
}

// ---------------------------------------------------------------------------------------------------
// Which disk it was. The counters write `disk_attach`; the log watch only reads it, through these.

/** A line this close to a disk's leaving belongs to the leaving. */
export const NEAR_MS = 120_000;

export interface AttachRow {
  id: number;
  unit_id: number;
  entry_id: number;
  bsd: string;
  bsd_under: string;
  location: number | null;
  volume_id: string | null;
  name_key: string | null;
  fs_type: string | null;
  tied_at: number | null;
  seen_after: number | null;
  first_at: number;
  last_at: number;
  ended_at: number | null;
  ended_how: string | null;
}

/** The row's life as far as it is known: from the sample before it was first seen to the sample that missed it. */
const ALIVE_AT = `COALESCE(a.seen_after, a.first_at - ${NEAR_MS}) <= ? AND (a.ended_at IS NULL OR a.ended_at >= ?)`;

/** One drive or none: two rows of the same drive (it left and came back between two samples) are the newer row. */
function oneDrive(rows: AttachRow[]): AttachRow | null {
  return rows.length && rows.every((r) => r.unit_id === rows[0].unit_id) ? rows[0] : null;
}

/** The disk that had this device name (`disk8`, `disk8s1`) at that moment; null: none, or it cannot be told. */
export function attachAt(db: Db, bsd: string, at: number): AttachRow | null {
  if (!/^disk\d+(s\d+)*$/.test(bsd)) return null;
  return oneDrive(db.prepare(`SELECT a.* FROM disk_attach a WHERE instr(a.bsd_under, ?) > 0 AND ${ALIVE_AT} ORDER BY a.first_at DESC`).all(` ${bsd} `, at, at) as unknown as AttachRow[]);
}

/** The disk whose volume had this name (given as `key16` of the name) at that moment. */
export function attachNamed(db: Db, nameKey: string, at: number): AttachRow | null {
  return oneDrive(db.prepare(`SELECT a.* FROM disk_attach a WHERE a.name_key = ? AND ${ALIVE_AT} ORDER BY a.first_at DESC`).all(nameKey, at, at) as unknown as AttachRow[]);
}

/** The disk at this USB place at that moment. */
export function attachAtLocation(db: Db, location: number, at: number): AttachRow | null {
  return oneDrive(db.prepare(`SELECT a.* FROM disk_attach a WHERE a.location = ? AND ${ALIVE_AT} ORDER BY a.first_at DESC`).all(location, at, at) as unknown as AttachRow[]);
}

/** The one attached disk the registry names with this product string (`key16` of it); null when several are. */
export function attachWithProduct(db: Db, productKey: string, at: number): AttachRow | null {
  if (!/^[0-9a-f]{16}$/.test(productKey)) return null;
  return oneDrive(
    db.prepare(`SELECT a.* FROM disk_attach a JOIN disk_units u ON u.unit_id = a.unit_id WHERE instr(u.product_keys, ?) > 0 AND ${ALIVE_AT} ORDER BY a.first_at DESC`).all(` ${productKey} `, at, at) as unknown as AttachRow[],
  );
}

/** One attach row by its id (null: none). */
export function attachById(db: Db, id: number): AttachRow | null {
  return (db.prepare('SELECT * FROM disk_attach WHERE id = ?').get(id) as unknown as AttachRow | undefined) ?? null;
}

/** The drive's newest attach row, tied to a volume or not (null: none). */
export function newestAttach(db: Db, unitId: number): AttachRow | null {
  return (db.prepare('SELECT * FROM disk_attach WHERE unit_id = ? ORDER BY first_at DESC, id DESC LIMIT 1').get(unitId) as unknown as AttachRow | undefined) ?? null;
}

/** The drive's newest attach row that the Mac tied to a volume (null: none). */
export function newestTiedAttach(db: Db, unitId: number): AttachRow | null {
  return (db.prepare('SELECT * FROM disk_attach WHERE unit_id = ? AND volume_id IS NOT NULL ORDER BY first_at DESC, id DESC LIMIT 1').get(unitId) as unknown as AttachRow | undefined) ?? null;
}

/** Every attach row still open (the disks attached at the last whole sample), oldest first. */
export function openAttach(db: Db): AttachRow[] {
  return db.prepare('SELECT * FROM disk_attach WHERE ended_at IS NULL ORDER BY first_at, id').all() as unknown as AttachRow[];
}

/** Every attach row that began or ended at or after `from`, oldest first (a disk's leavings and comings). */
export function attachChangedSince(db: Db, from: number): AttachRow[] {
  return db.prepare('SELECT * FROM disk_attach WHERE first_at >= ? OR ended_at >= ? ORDER BY first_at, id').all(from, from) as unknown as AttachRow[];
}

/** The disk that carried this volume (its id, any letter case) at that moment. */
export function attachWithVolume(db: Db, volumeId: string, at: number): AttachRow | null {
  return oneDrive(db.prepare(`SELECT a.* FROM disk_attach a WHERE a.volume_id = ? AND ${ALIVE_AT} ORDER BY a.first_at DESC`).all(volumeId.toUpperCase(), at, at) as unknown as AttachRow[]);
}

// ---------------------------------------------------------------------------------------------------
// What the readers cost.

export type RunOutcome = 'whole' | 'cut' | 'failed' | 'missing' | 'held';
export const outcomeOf = (a: MacAnswer): RunOutcome => (a.ok ? 'whole' : a.why === 'missing' ? 'missing' : a.why === 'failed' ? 'failed' : 'cut');

/** One run of a reader (or one turn it skipped for a viewing: `held`, which is no run). */
export function noteRun(db: Db, reader: string, outcome: RunOutcome, ms: number, at: number = Date.now()): void {
  const took = Math.max(0, Math.round(ms));
  db.prepare(
    `INSERT INTO disk_reader_hours (reader, hour, runs, ${outcome}, ms_sum, ms_max) VALUES (?, ?, ?, 1, ?, ?)
     ON CONFLICT(reader, hour) DO UPDATE SET runs = runs + excluded.runs, ${outcome} = ${outcome} + 1, ms_sum = ms_sum + excluded.ms_sum, ms_max = max(ms_max, excluded.ms_max)`,
  ).run(reader, Math.floor(at / 3_600_000), outcome === 'held' ? 0 : 1, took, took);
}

// ---------------------------------------------------------------------------------------------------
// Each disk's role, from what Core has on file (volume ids): never from a name or a device number.

export interface RolesInput {
  /** `StackManager.rememberedDisks()`: the volume ids on file for the library's disks. */
  remembered: { root: string; uuid: string; extra: boolean }[];
  /** The roots of `settings.libraryDisks`, in their order: the second library disk is "disk 2". */
  extraRoots: string[];
  /** The library move's record (`migrate`). */
  migrate: { phase?: string; source?: string; target?: string; sourceUuid?: string; targetUuid?: string } | null;
  /** The notes of erases whose end the Mac never told (`disks.erasePending`). */
  erasePending: { uuid: string; name: string | null }[];
}
export interface DiskRole {
  watchedAs: 'library' | 'copy-target' | 'copy-source' | 'awaiting-erase';
  /** For State now and the report: a role, never a name. */
  label: string;
  /** For the screen and Telegram only: the name the owner knows the disk by (null: not known). */
  name: string | null;
}

const mountName = (p?: string | null): string | null => /^\/Volumes\/([^/]+)/.exec(p ?? '')?.[1] ?? null;

/**
 * The disks Core works with, by volume id in capitals: every library disk, the target and the source of a library
 * copy, a disk waiting for its erase. A disk in two roles has the first of these. Any other disk has no role.
 */
export function diskRoles(i: RolesInput): Map<string, DiskRole> {
  const out = new Map<string, DiskRole>();
  const put = (uuid: string | null | undefined, role: DiskRole) => {
    const k = (uuid ?? '').toUpperCase();
    if (k && !out.has(k)) out.set(k, role);
  };
  for (const d of i.remembered) {
    const n = d.extra ? i.extraRoots.indexOf(d.root) : -1;
    put(d.uuid, { watchedAs: 'library', label: d.extra ? (n >= 0 ? `disk ${n + 2}` : 'a library disk') : 'Main', name: mountName(d.root) });
  }
  const m = i.migrate;
  // A copy that is paused or stopped on an error still has both ends on file: its target holds a part copy.
  if (m && ['copying', 'paused', 'copied', 'switching', 'error', 'done'].includes(m.phase ?? '')) {
    put(m.targetUuid, { watchedAs: 'copy-target', label: 'copy target', name: mountName(m.target) });
    put(m.sourceUuid, { watchedAs: 'copy-source', label: m.phase === 'done' ? 'old library disk' : 'copy source', name: mountName(m.source) });
  }
  for (const e of i.erasePending) put(e.uuid, { watchedAs: 'awaiting-erase', label: 'waiting for erase', name: e.name });
  return out;
}

/** The roles as Core's own records give them right now (the engines' manager, Settings, the state store). */
export function rolesNow(d: {
  stack: { rememberedDisks(): { root: string; uuid: string; extra: boolean }[] };
  settings: { get(): { libraryDisks?: { root: string }[] | null } };
  state: { get<T>(key: string): T | null };
}): Map<string, DiskRole> {
  return diskRoles({
    remembered: d.stack.rememberedDisks(),
    extraRoots: (d.settings.get().libraryDisks ?? []).map((x) => x.root),
    migrate: d.state.get<RolesInput['migrate']>('migrate'),
    erasePending: (d.state.get<RolesInput['erasePending']>('disks.erasePending') ?? []).filter((e) => !!e && typeof e.uuid === 'string'),
  });
}

// ---------------------------------------------------------------------------------------------------
// What step 1 expects of the reader behind the report's section "Library disks — what they are" (0.9.296).
// That reader is the only place that asks the Mac about a volume; step 1 extends it and adds no second one.

export interface DiskFact {
  /** The volume's id as the Mac says it. */
  volumeId: string;
  /** The volume's own device then ('disk8s1'), and its whole disk ('disk8'). */
  device: string;
  whole: string | null;
  /**
   * The volume's OWN name, as the file system keeps it (diskutil's "Volume Name"), never the folder it is mounted on:
   * after a drop the folder can read '<name> 1' while the file system's lines still say '<name>'. In memory only:
   * stored as `key16` of it.
   */
  volumeName: string | null;
  /** 'hfs', 'apfs', … */
  fsType: string | null;
  /** An APFS volume: the devices of its container's physical store ('disk7s2'); [] for any other, or not known. */
  stores: string[];
  /** How it is connected, as the Mac says it ('USB', …). */
  bus: string | null;
}
export interface DiskFacts {
  /** When the Mac was asked. */
  at: number;
  disks: DiskFact[];
  /** The Mac's disk sleep setting in minutes (0: never); null: could not find out. */
  diskSleepMinutes: number | null;
}

/**
 * The facts reader, for whoever needs it outside the counters (the log watch ties a certain sign through it when the
 * counters could not). Set once at Core's start by the counters' half; null off a Mac, in tests, or before it is set.
 * Its answer null is "could not find out". It is one flight with its own limits; its callers never ask it while
 * somebody watches.
 */
export const diskFactsReader: { ask: (() => Promise<DiskFacts | null>) | null } = { ask: null };
