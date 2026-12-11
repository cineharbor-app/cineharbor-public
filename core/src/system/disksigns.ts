/**
 * Disk health, step 1: the two certain signs, judged, shown on Home and told by Telegram once per disk and sign.
 *
 * - `surface`: the Mac's own "diskN: media error." line (IOMediaBSDClient.cpp, the kernel's word for kIOReturnBadMedia).
 * - `structure`: the file system's own "hfs_mark_inconsistent: Runtime corruption detected on …" line (hfs_vfsops.c).
 *
 * A sign is kept per volume (`disk_told`), not per drive, so that telling never hangs on the counters' reading of the
 * registry. Nothing here decides, deletes, moves, ejects, repairs or stops anything: it only shows and tells.
 * docs/STATE-MACHINES.md 6.20.
 */
import { inTransaction, type Db } from '../db.ts';
import {
  NEAR_MS,
  attachAt,
  attachAtLocation,
  attachById,
  attachChangedSince,
  attachNamed,
  attachWithProduct,
  attachWithVolume,
  heldByViewing,
  key16,
  newestAttach,
  newestTiedAttach,
  type AttachRow,
  type DiskFacts,
  type DiskRole,
} from './diskwatchseam.ts';
import type { HealthItem } from './health.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type SignClass = 'surface' | 'structure';
export type SignWord = 'media' | 'damage' | 'damageBack' | 'damageEither';
/** What Telegram is asked to say (the name is the role's, as the owner sees it in Finder). */
export interface SignTell {
  sign: 'media' | 'damage' | 'damageEither';
  disk: string;
  other?: string;
  at: number;
}
/** `unsure`: the send ran out of time and Telegram may have it (counted as sent: never twice). */
export type TellOutcome = 'sent' | 'unsure' | 'off' | 'failed';

export interface ToldRow {
  volume_id: string;
  class: SignClass;
  unit_id: number | null;
  other_volume: string | null;
  first_at: number;
  last_at: number;
  n: number;
  shown_from: number;
  seen_at: number | null;
  telegram: string;
  telegram_at: number | null;
  telegram_tries: number;
}

/** The judge's memory: a role missed once (by event id), the last facts answer and when the Mac was last asked. */
export interface JudgeMemory {
  misses: Map<number, number>;
  factsAskedAt: number | null;
  facts: DiskFacts | null;
  asks: number;
  firstHeldAt?: number | null;
}

interface Ev {
  id: number;
  at: number;
  last_at: number;
  unit_id: number | null;
  attach_id: number | null;
  volume_id: string | null;
  kind: string;
  n: number;
  detail: string | null;
  fold: string;
}

export const classOf = (kind: string): SignClass => (kind === 'media' ? 'surface' : 'structure');
const whole = (dev: string) => dev.replace(/s\d+.*$/, '');

/** What a stored event can still be tied by: its fold key's third part (`a<id>`, a device, `n:`, `p:`, `l:`). */
export function foldPart(fold: string): { attach?: number; dev?: string; name?: string; product?: string; location?: number } {
  const p = fold.split('|')[2] ?? '-';
  if (/^a\d+$/.test(p)) return { attach: +p.slice(1) };
  if (/^disk\d+(s\d+)*$/.test(p)) return { dev: p };
  if (p.startsWith('n:')) return { name: p.slice(2) };
  if (p.startsWith('p:')) return { product: p.slice(2) };
  if (p.startsWith('l:')) return { location: +p.slice(2) };
  return {};
}

/** The counters' tie, read again (a later facts answer may have tied the attach row since). */
function tieAgain(db: Db, e: Ev): AttachRow | null {
  const p = foldPart(e.fold);
  if (p.attach) return attachById(db, p.attach);
  if (p.dev) return attachAt(db, p.dev, e.at);
  if (p.name) return attachNamed(db, p.name, e.at);
  if (p.product) return attachWithProduct(db, p.product, e.at);
  if (p.location !== undefined) return attachAtLocation(db, p.location, e.at);
  return null;
}

/**
 * Pure: the volume a sign belongs to by the Mac's own answer. Only watched volumes count (their id has a role), in the
 * roles' order. A media line's device fits a fact when it is the fact's device, its whole, one of its stores, or the whole
 * disk of one of these; used only within 30 minutes of the event and with no attach row begun or ended between the two
 * (device numbers move). A damage line's volume name fits by its key (names do not move: no time limit); two watched
 * volumes of that name are the volume and `other`.
 */
export function tieByFacts(
  e: { kind: string; at: number; dev?: string; nameKey?: string },
  facts: DiskFacts,
  roles: Map<string, DiskRole>,
  movedBetween: boolean,
): { volume: string; other: string | null; devs: string[] } | null {
  const watched = [...roles.keys()].map((v) => facts.disks.find((f) => f.volumeId.toUpperCase() === v)).filter((f): f is NonNullable<typeof f> => !!f);
  if (e.kind === 'media') {
    if (!e.dev || Math.abs(facts.at - e.at) > 30 * MIN || movedBetween) return null;
    const fits = watched.find((f) => {
      const devs = [f.device, f.whole, ...f.stores].filter((x): x is string => !!x);
      return devs.includes(e.dev!) || devs.map(whole).includes(e.dev!) || devs.map(whole).includes(whole(e.dev!));
    });
    return fits ? { volume: fits.volumeId.toUpperCase(), other: null, devs: [f2w(fits.device), ...fits.stores.map(whole)] } : null;
  }
  if (!e.nameKey) return null;
  const named = watched.filter((f) => f.volumeName !== null && key16(f.volumeName) === e.nameKey);
  if (!named.length) return null;
  return { volume: named[0].volumeId.toUpperCase(), other: named[1]?.volumeId.toUpperCase() ?? null, devs: [f2w(named[0].device), ...named[0].stores.map(whole)] };
}
const f2w = (d: string) => whole(d);

/**
 * Pure: what to do with one sign once its volume is known (or not). 1: not before the log was read two minutes past
 * it, and the counters sampled after it (or 15 minutes went by). 3: not one of Core's disks only after two reads five
 * minutes apart. 4: a damage line next to its disk leaving belongs to the leaving; a media error is only marked. 5: it
 * counts, and the line of (volume, class) is made, grown, or shown anew.
 */
export function judgeEvent(
  e: { at: number; last_at: number; kind: string; n: number },
  row: ToldRow | null,
  ev: { readTo: number | null; countersAt: number | null; volume: string | null; other: string | null; unit: number | null; watched: 'yes' | 'no-yet' | 'no'; nearDrop: boolean },
  now: number,
): { do: 'wait' } | { do: 'skip'; why: 'with-drop' | 'not-watched' | 'disk-not-known' } | { do: 'count'; told: ToldRow | null } {
  if (ev.readTo === null || ev.readTo < e.last_at + NEAR_MS) return { do: 'wait' };
  if (!(ev.countersAt !== null && ev.countersAt >= e.last_at + MIN) && now - e.last_at < 15 * MIN) return { do: 'wait' };
  if (!ev.volume) return now - e.at >= DAY ? { do: 'skip', why: 'disk-not-known' } : { do: 'wait' };
  if (ev.watched === 'no-yet') return { do: 'wait' };
  if (ev.watched === 'no') return { do: 'skip', why: 'not-watched' };
  const cls = classOf(e.kind);
  if (ev.nearDrop && cls === 'structure') return { do: 'skip', why: 'with-drop' };
  if (!row) return { do: 'count', told: { volume_id: ev.volume, class: cls, unit_id: ev.unit, other_volume: ev.other, first_at: e.at, last_at: e.last_at, n: e.n, shown_from: now, seen_at: null, telegram: 'owed', telegram_at: null, telegram_tries: 0 } };
  if (row.seen_at === null) return { do: 'count', told: { ...row, n: row.n + e.n, last_at: Math.max(row.last_at, e.last_at), first_at: Math.min(row.first_at, e.at), unit_id: row.unit_id ?? ev.unit, other_volume: row.other_volume ?? ev.other } };
  if (e.at > row.seen_at) {
    // Seen, and a later line: shown anew; a second message only when the first is more than a day old.
    const again = row.telegram_at === null || now - row.telegram_at > DAY;
    return { do: 'count', told: { ...row, first_at: e.at, last_at: e.last_at, n: e.n, shown_from: now, seen_at: null, unit_id: row.unit_id ?? ev.unit, ...(again ? { telegram: 'owed' } : {}) } };
  }
  // Not later than his "I saw it": counted, the line unchanged.
  return { do: 'count', told: null };
}

/** Part of a disk leaving: a drop or a USB termination of the same drive within two minutes, or its attach row ended then. */
function nearDrop(db: Db, e: Ev, unit: number | null, wholes: string[]): boolean {
  const drops = db
    .prepare(
      "SELECT * FROM disk_events WHERE source = 'log' AND (kind = 'drop' OR (kind = 'usb-note' AND json_extract(detail, '$.what') = 'terminate')) AND at <= ? AND last_at >= ?",
    )
    .all(e.last_at + NEAR_MS, e.at - NEAR_MS) as unknown as Ev[];
  for (const d of drops) {
    if (unit !== null && d.unit_id !== null) {
      if (d.unit_id === unit) return true;
      continue;
    }
    const p = foldPart(d.fold);
    const dev = p.dev ?? (p.attach ? attachById(db, p.attach)?.bsd : undefined);
    if (dev && wholes.includes(whole(dev))) return true;
  }
  const rows: AttachRow[] = unit !== null ? (db.prepare('SELECT * FROM disk_attach WHERE unit_id = ? AND ended_at IS NOT NULL').all(unit) as unknown as AttachRow[]) : [];
  if (e.attach_id) {
    const a = attachById(db, e.attach_id);
    if (a?.ended_at) rows.push(a);
  }
  return rows.some((a) => a.ended_at !== null && e.last_at >= a.last_at - NEAR_MS && e.at <= a.ended_at + NEAR_MS);
}

export interface JudgeContext {
  db: Db;
  roles: Map<string, DiskRole>;
  readTo: number | null;
  countersAt: number | null;
  now: number;
  memory: JudgeMemory;
  /** Whether somebody watches now (the seam's `watchingNow`): the Mac is not asked then. */
  watch: () => { watching: boolean; since: number | null };
  /** The facts reader (null: not set, "could not find out"). */
  facts: (() => Promise<DiskFacts | null>) | null;
  log: (m: string) => void;
}

/** Every sign not judged yet: tie it, then judge it (`judgeEvent`), and write the event and its line in one transaction. */
export function judgeSigns(c: JudgeContext): void {
  const { db, now, memory } = c;
  const events = db
    .prepare(
      "SELECT * FROM disk_events WHERE source = 'log' AND counted IS NULL AND (kind = 'media' OR (kind = 'fs-damage' AND json_extract(detail, '$.why') = 'runtime')) ORDER BY at, id",
    )
    .all() as unknown as Ev[];
  let askWanted = false;
  for (const e of events) {
    const detail = JSON.parse(e.detail ?? '{}') as Record<string, unknown>;
    let vol = e.volume_id?.toUpperCase() ?? null;
    let unit = e.unit_id;
    let attach = e.attach_id;
    let other = (detail.other as string | undefined) ?? null;
    const p = foldPart(e.fold);
    let wholes: string[] = Array.isArray(detail.devs) ? (detail.devs as string[]) : [];
    // Not before the log was read two minutes past it: the tie can wait as well.
    if (c.readTo === null || c.readTo < e.last_at + NEAR_MS) continue;
    if (!vol) {
      const row = tieAgain(db, e);
      if (row) {
        unit = row.unit_id;
        attach = row.id;
        if (row.volume_id) {
          vol = row.volume_id.toUpperCase();
          detail.tie = 'counters';
        }
      }
    }
    if (!vol && c.readTo >= e.last_at + 3 * MIN) {
      if (memory.facts) {
        const moved = attachChangedSince(db, Math.min(e.at, memory.facts.at)).some((a) => between(a.first_at, e.at, memory.facts!.at) || (a.ended_at !== null && between(a.ended_at, e.at, memory.facts!.at)));
        const t = tieByFacts({ kind: e.kind, at: e.at, dev: p.dev, nameKey: p.name }, memory.facts, c.roles, moved);
        if (t) {
          vol = t.volume;
          other = t.other;
          wholes = t.devs;
          unit = attachWithVolume(db, vol, e.at)?.unit_id ?? unit;
          detail.tie = 'facts';
          if (other) detail.other = other;
          detail.devs = wholes;
        }
      }
      if (!vol) askWanted = true;
    }
    if (attach && !wholes.length) {
      const a = attachById(db, attach);
      if (a) wholes = [whole(a.bsd)];
    }
    if (!wholes.length && p.dev) wholes = [whole(p.dev)];
    let watched: 'yes' | 'no-yet' | 'no' = 'yes';
    if (vol) {
      const has = c.roles.has(vol) || (!!other && c.roles.has(other));
      if (has) memory.misses.delete(e.id);
      else {
        const first = memory.misses.get(e.id);
        if (first === undefined) memory.misses.set(e.id, now);
        watched = first !== undefined && now - first >= 5 * MIN ? 'no' : 'no-yet';
      }
    }
    const near = vol ? nearDrop(db, e, unit, wholes) : false;
    const cls = classOf(e.kind);
    const row = vol ? ((db.prepare('SELECT * FROM disk_told WHERE volume_id = ? AND class = ?').get(vol, cls) as unknown as ToldRow | undefined) ?? null) : null;
    const verdict = judgeEvent(e, row, { readTo: c.readTo, countersAt: c.countersAt, volume: vol, other, unit, watched, nearDrop: near }, now);
    if (near && cls === 'surface') detail.nearDrop = true;
    const tieChanged = vol !== (e.volume_id?.toUpperCase() ?? null) || unit !== e.unit_id || attach !== e.attach_id;
    if (verdict.do === 'wait') {
      if (tieChanged) db.prepare('UPDATE disk_events SET unit_id = ?, attach_id = ?, volume_id = ?, detail = ? WHERE id = ?').run(unit, attach, vol, JSON.stringify(detail), e.id);
      continue;
    }
    inTransaction(db, () => {
      if (verdict.do === 'skip') {
        db.prepare('UPDATE disk_events SET unit_id = ?, attach_id = ?, volume_id = ?, detail = ?, counted = 0, why_not = ?, judged_at = ? WHERE id = ?').run(unit, attach, vol, JSON.stringify(detail), verdict.why, now, e.id);
        return;
      }
      db.prepare('UPDATE disk_events SET unit_id = ?, attach_id = ?, volume_id = ?, detail = ?, counted = 1, why_not = NULL, judged_at = ? WHERE id = ?').run(unit, attach, vol, JSON.stringify(detail), now, e.id);
      const t = verdict.told;
      if (t)
        db.prepare(
          `INSERT INTO disk_told (volume_id, class, unit_id, other_volume, first_at, last_at, n, shown_from, seen_at, telegram, telegram_at, telegram_tries) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(volume_id, class) DO UPDATE SET unit_id = excluded.unit_id, other_volume = excluded.other_volume, first_at = excluded.first_at, last_at = excluded.last_at, n = excluded.n, shown_from = excluded.shown_from, seen_at = excluded.seen_at, telegram = excluded.telegram`,
        ).run(t.volume_id, t.class, t.unit_id, t.other_volume, t.first_at, t.last_at, t.n, t.shown_from, t.seen_at, t.telegram, t.telegram_at, t.telegram_tries);
    });
    memory.misses.delete(e.id);
  }
  // One question to the Mac for all signs that could not be tied: never while somebody watches, at most one in 10
  // minutes, never awaited here (its answer is used at the next judging).
  const ask = c.facts;
  if (askWanted && ask && (memory.factsAskedAt === null || now - memory.factsAskedAt >= 10 * MIN)) {
    const w = c.watch();
    if (!w.watching) memory.firstHeldAt = null;
    else {
      memory.firstHeldAt ??= now;
      if (heldByViewing(w, memory.firstHeldAt, memory.factsAskedAt, now)) return;
    }
    memory.factsAskedAt = now;
    memory.asks++;
    void ask()
      .then((f) => {
        if (f) memory.facts = f;
      })
      .catch((err) => c.log(`Disk signs: the Mac's answer about the volumes failed (${err instanceof Error ? err.message : err})`));
  }
}
const between = (t: number, a: number, b: number) => t >= Math.min(a, b) && t <= Math.max(a, b);

/** The name and role a line shows: the volume's role, or (a surface sign outlives an erase) the drive's newest volume's. */
function roleFor(db: Db, roles: Map<string, DiskRole>, r: ToldRow): DiskRole | null {
  const own = roles.get(r.volume_id) ?? (r.other_volume ? roles.get(r.other_volume) : undefined);
  if (own) return own;
  if (r.class === 'surface' && r.unit_id !== null) {
    const v = newestTiedAttach(db, r.unit_id)?.volume_id;
    if (v) return roles.get(v.toUpperCase()) ?? null;
  }
  return null;
}

/** The sentence a told row reads as now (5.4): the disk connected again after its damage line is said so. */
function wordOf(db: Db, r: ToldRow): { sign: SignWord; again?: number } {
  if (r.class === 'surface') return { sign: 'media' };
  if (r.other_volume) return { sign: 'damageEither' };
  let again: number | null = null;
  if (r.unit_id !== null) {
    const a = newestAttach(db, r.unit_id);
    if (a && a.first_at > r.last_at) again = a.first_at;
  }
  if (again === null) {
    const m = db
      .prepare("SELECT max(at) AS at FROM disk_events WHERE source = 'log' AND kind = 'mount-note' AND json_extract(detail, '$.what') = 'mounted' AND volume_id = ? AND at > ?")
      .get(r.volume_id, r.last_at) as { at: number | null };
    again = m.at;
  }
  return again !== null ? { sign: 'damageBack', again } : { sign: 'damage' };
}

/** Home's items: one per line that is shown (not seen, under 30 days old, the disk still one of Core's). Fresh each time. */
export function signItems(db: Db, roles: Map<string, DiskRole>, now: number): HealthItem[] {
  const rows = db.prepare('SELECT * FROM disk_told WHERE seen_at IS NULL AND last_at >= ? ORDER BY first_at, volume_id, class').all(now - 30 * DAY) as unknown as ToldRow[];
  const items: HealthItem[] = [];
  for (const r of rows) {
    const role = roleFor(db, roles, r);
    if (!role) continue;
    const w = wordOf(db, r);
    const name = (r.other_volume ? roles.get(r.volume_id)?.name : role.name) ?? '—';
    const other = r.other_volume ? (roles.get(r.other_volume)?.name ?? '—') : undefined;
    items.push({
      id: 'diskSign',
      level: 'warn',
      params: {
        key: `${key16(r.volume_id)}:${r.class}`,
        sign: w.sign,
        disk: name,
        ...(other !== undefined ? { other } : {}),
        n: r.n,
        first: new Date(r.first_at).toISOString(),
        last: new Date(r.last_at).toISOString(),
        ...(w.again ? { again: new Date(w.again).toISOString() } : {}),
      },
    });
  }
  return items;
}

/** "I saw it": the line of that key leaves for good (a later line shows it anew). Whether or not a row changed: ok. */
export function markSeen(db: Db, key: string, now: number): boolean {
  const m = /^([0-9a-f]{16}):(surface|structure)$/.exec(key);
  if (!m) return false;
  const rows = db.prepare('SELECT volume_id FROM disk_told WHERE class = ? AND seen_at IS NULL').all(m[2]) as unknown as { volume_id: string }[];
  for (const r of rows) if (key16(r.volume_id) === m[1]) db.prepare('UPDATE disk_told SET seen_at = ? WHERE volume_id = ? AND class = ? AND seen_at IS NULL').run(now, r.volume_id, m[2]);
  return true;
}

/**
 * Telegram, once per line: `owed` → `sending` (written first, rule 1) → sent / off / owed again (failed) / gave-up (12
 * tries). A `sending` left for two minutes was cut by a restart: it counts as sent, so nothing is ever sent twice.
 */
export async function sendOwed(c: { db: Db; roles: () => Map<string, DiskRole>; now: () => number; tell: (s: SignTell) => Promise<TellOutcome>; log: (m: string) => void }): Promise<void> {
  const { db } = c;
  db.prepare("UPDATE disk_told SET telegram = 'sent', telegram_at = ? WHERE telegram = 'sending' AND telegram_at < ?").run(c.now(), c.now() - 2 * MIN);
  const owed = db.prepare("SELECT volume_id, class FROM disk_told WHERE telegram = 'owed' ORDER BY first_at").all() as unknown as { volume_id: string; class: SignClass }[];
  for (const o of owed) {
    // Read again (rule 3): a tap or the judge may have changed it since the list above.
    const r = db.prepare("SELECT * FROM disk_told WHERE volume_id = ? AND class = ? AND telegram = 'owed'").get(o.volume_id, o.class) as unknown as ToldRow | undefined;
    if (!r) continue;
    const roles = c.roles();
    const role = roleFor(db, roles, r);
    const sign: SignTell['sign'] = r.class === 'surface' ? 'media' : r.other_volume ? 'damageEither' : 'damage';
    const disk = (r.other_volume ? roles.get(r.volume_id)?.name : role?.name) ?? '—';
    const other = r.other_volume ? (roles.get(r.other_volume)?.name ?? '—') : undefined;
    db.prepare("UPDATE disk_told SET telegram = 'sending', telegram_at = ? WHERE volume_id = ? AND class = ?").run(c.now(), r.volume_id, r.class);
    let out: TellOutcome;
    try {
      out = await c.tell({ sign, disk, ...(other !== undefined ? { other } : {}), at: r.first_at });
    } catch (e) {
      c.log(`Disk signs: the message failed (${e instanceof Error ? e.message : e})`);
      out = 'failed';
    }
    const next = out === 'sent' || out === 'unsure' ? 'sent' : out === 'off' ? 'off' : r.telegram_tries + 1 >= 12 ? 'gave-up' : 'owed';
    db.prepare("UPDATE disk_told SET telegram = ?, telegram_at = ?, telegram_tries = telegram_tries + ? WHERE volume_id = ? AND class = ? AND telegram = 'sending'").run(
      next,
      c.now(),
      out === 'failed' ? 1 : 0,
      r.volume_id,
      r.class,
    );
  }
}

const utc = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

/** Report section 6.4: the two certain signs, by role only. */
export function signsSection(db: Db, roles: Map<string, DiskRole>, now: number, memory: JudgeMemory | null): string {
  const out: string[] = [];
  const shown = signItems(db, roles, now);
  const rows = db.prepare('SELECT * FROM disk_told ORDER BY first_at').all() as unknown as ToldRow[];
  const label = (r: ToldRow) => roleFor(db, roles, r)?.label ?? 'a disk no longer watched';
  out.push(`shown on Home now: ${shown.length ? shown.map((i) => `${rows.find((r) => `${key16(r.volume_id)}:${r.class}` === i.params?.key)?.class ?? '?'} (${i.params?.sign})`).join(', ') : 'none'}`);
  for (const r of rows) {
    const ev = db
      .prepare("SELECT detail FROM disk_events WHERE source = 'log' AND counted = 1 AND volume_id = ? AND kind = ? ORDER BY at DESC LIMIT 1")
      .get(r.volume_id, r.class === 'surface' ? 'media' : 'fs-damage') as { detail: string | null } | undefined;
    const d = JSON.parse(ev?.detail ?? '{}') as { tie?: string; s?: string; nearDrop?: boolean };
    out.push(
      `told: ${label(r)}${r.other_volume ? ` or ${roles.get(r.other_volume)?.label ?? 'a disk no longer watched'}` : ''} · ${r.class} · ${r.n} line(s), first ${utc(r.first_at)} UTC, last ${utc(r.last_at)} UTC · tied by ${d.tie === 'facts' ? "the Mac's answer" : 'the counters'} · sender ${d.s ?? '?'} · next to a leaving: ${d.nearDrop ? 'yes' : 'no'} · Telegram ${r.telegram}${r.telegram_at ? ` ${utc(r.telegram_at)} UTC` : ''}${r.telegram_tries ? ` (${r.telegram_tries} failed tries)` : ''} · ${r.seen_at ? `seen by the owner ${utc(r.seen_at)} UTC` : 'not seen yet'}`,
    );
  }
  const n = (sql: string, ...a: (number | string)[]) => Number((db.prepare(sql).get(...a) as { n: number | null }).n ?? 0);
  const certain = "(kind = 'media' OR (kind = 'fs-damage' AND json_extract(detail, '$.why') = 'runtime'))";
  const waiting = n(`SELECT count(*) AS n FROM disk_events WHERE source = 'log' AND counted IS NULL AND ${certain}`);
  const why = (w: string) => n(`SELECT count(*) AS n FROM disk_events WHERE source = 'log' AND counted = 0 AND why_not = ? AND at >= ?`, w, now - 30 * DAY);
  const byFacts = n(`SELECT count(*) AS n FROM disk_events WHERE source = 'log' AND json_extract(detail, '$.tie') = 'facts' AND at >= ?`, now - 30 * DAY);
  out.push(
    `waiting to be judged: ${waiting} · not told (30 days): with-drop ${why('with-drop')} · not-watched ${why('not-watched')} · disk-not-known ${why('disk-not-known')} · tied only by the Mac's answer (30 days): ${byFacts} · the Mac asked for a sign: ${memory?.asks ?? 0} times since CineHarbor started, last ${memory?.factsAskedAt ? `${utc(memory.factsAskedAt)} UTC` : 'never'}`,
  );
  return out.join('\n');
}
