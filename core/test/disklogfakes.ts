// Fakes for the disk log watch's tests (disklog.test.ts, disksigns.test.ts): a Mac whose log is a list of lines this file
// keeps, answered by stretch as `log show --start --end` answers; attach rows as the counters' half writes them; a
// cursor read up to a moment. A real database (Core's own migrations). Made-up names only.
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import * as L from '../src/system/disklog.ts';
import * as S from '../src/system/diskwatchseam.ts';

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const T0 = Date.UTC(2026, 10, 23, 12, 0, 0);

export type Entry = { at: number; sender: string | null; words: string; readable?: number; thread?: string };
type Answer = (args: string[], o: { limitMs: number }) => Promise<import('../src/system/diskwatchseam.ts').MacAnswer> | import('../src/system/diskwatchseam.ts').MacAnswer;

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** One line as `log show --style compact` prints it (local wall time). */
export function compact(e: Entry): string {
  const d = new Date(e.at);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  return `${stamp} Df kernel[0:${e.thread ?? '1a2b'}] ${e.sender === null ? '' : `(${e.sender}) `}${e.words}`;
}
export const localMs = (s: string) => {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(s)!;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
};

/** A Mac: its log (lines become readable at `readable`), its disks' attach rows, roles, Telegram. */
export function world(o: { now?: number; answer?: Answer } = {}) {
  const db = openDb(':memory:');
  const state = new StateStore(db);
  const clock = { now: o.now ?? T0 };
  const log: Entry[] = [];
  const calls: { lane: string; cmd: string; args: string[]; limitMs: number; background?: boolean }[] = [];
  const roles = new Map<string, import('../src/system/diskwatchseam.ts').DiskRole>();
  const told: import('../src/system/disksigns.ts').SignTell[] = [];
  const tg = { out: 'sent' as import('../src/system/disksigns.ts').TellOutcome };
  const facts: { fn: (() => Promise<import('../src/system/diskwatchseam.ts').DiskFacts | null>) | null } = { fn: null };
  const fromLog: Answer = (args) => {
    const s = args.indexOf('--start');
    const from = localMs(args[s + 1]);
    const to = localMs(args[args.indexOf('--end') + 1]) + 999;
    const lines = log.filter((e) => e.at >= from && e.at <= to && (e.readable ?? e.at) <= clock.now).sort((a, b) => a.at - b.at);
    return { ok: true, stdout: lines.length ? `Timestamp               Ty Process[PID:TID]\n${lines.map(compact).join('\n')}\n` : 'Timestamp               Ty Process[PID:TID]\n', ms: 800 };
  };
  const w = new L.DiskLog({
    db,
    state,
    roles: () => roles,
    tell: async (s) => {
      told.push(s);
      return tg.out;
    },
    log: () => {},
    now: () => clock.now,
    run: async (lane, cmd, args, opt) => {
      calls.push({ lane, cmd, args, limitMs: opt.limitMs, background: opt.background });
      return (o.answer ?? fromLog)(args, opt);
    },
    facts: () => facts.fn,
  });
  return { db, state, clock, log, calls, roles, told, tg, facts, w, fromLog };
}

/** A drive and one life of it (what the counters' half writes). */
export function attach(db: import('../src/db.ts').Db, a: { unit: number; bsd: string; under?: string[]; volume?: string | null; name?: string | null; fs?: string; first: number; last?: number; ended?: number | null; location?: number | null; seenAfter?: number | null; products?: string[] }): number {
  db.prepare("INSERT OR IGNORE INTO disk_units (unit_id, bus, tied_by, first_at, last_at, product_keys) VALUES (?, 'usb', 'serial', ?, ?, ?)").run(a.unit, a.first, a.first, ` ${(a.products ?? []).map(S.key16).join(' ')} `);
  const r = db
    .prepare('INSERT INTO disk_attach (unit_id, entry_id, bsd, bsd_under, location, volume_id, name_key, fs_type, tied_at, seen_after, first_at, last_at, ended_at, ended_how) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      a.unit,
      a.unit * 1000 + Math.floor(a.first / MIN),
      a.bsd,
      ` ${(a.under ?? [a.bsd, `${a.bsd}s1`, `${a.bsd}s2`]).join(' ')} `,
      a.location ?? null,
      a.volume ?? null,
      a.name ? S.key16(a.name) : null,
      a.fs ?? 'hfs',
      a.volume ? a.first : null,
      a.seenAfter ?? a.first - MIN,
      a.first,
      a.last ?? a.ended ?? a.first + 10 * HOUR,
      a.ended ?? null,
      a.ended ? 'gone' : null,
    );
  return Number(r.lastInsertRowid);
}

/** A cursor that has read up to `readTo` (so a tick reads one short stretch), with the reach probes already done. */
export function readUntil(state: import('../src/discovery/candidates.ts').StateStore, readTo: number, o: Partial<import('../src/system/disklog.ts').LogCursor> = {}) {
  state.set(S.LOG_CURSOR_KEY, { readTo, tail: [], tailFrom: null, span: L.SPAN_MS, failed: 0, failedSince: null, nextAt: null, reachAt: readTo, shapesDropped: 0, ...o });
}
export const events = (db: import('../src/db.ts').Db) => db.prepare("SELECT * FROM disk_events WHERE source = 'log' ORDER BY at, id").all() as unknown as import('../src/system/disklog.ts').EventRow[];
export const polls = (db: import('../src/db.ts').Db) => db.prepare('SELECT * FROM disk_log_polls ORDER BY id').all() as unknown as { outcome: string; lines: number; fresh: number; late: number; outside: number; senders: string | null; from_at: number; to_at: number; said: string | null; exit_code: number | null }[];
export const cursor = (state: import('../src/discovery/candidates.ts').StateStore) => state.get<import('../src/system/disklog.ts').LogCursor>(S.LOG_CURSOR_KEY)!;

