/**
 * Every path Core keeps, moved from one disk's mount to another in one step: the rename of a library disk from the app
 * (`diskrename.ts`). A SWEEP, not a list: a list of columns made today misses the column or the key a feature adds next
 * month, and one old path left behind sends the engines or Organize to a disk that is no longer there.
 *
 * What it walks: every TEXT column of every table (read from SQLite's own catalogue), each value parsed as JSON when it
 * parses (strings and object KEYS mapped, at any depth) or else taken as a string. Left out on purpose:
 * - `secrets` (never read here), and disk health's tables (`disk_*`: volume ids and name hashes, never a path);
 * - two state keys: `disks.rename` (the rename's own record holds both names on purpose) and `migrate` (the library
 *   move's record says where its disks were; only migrate.ts reads it, and changing it would change the move).
 *
 * A path is under a mount when it IS the mount or begins with the mount and "/" ("/Volumes/Main 1/x" is not under
 * "/Volumes/Main"). Case counts. Two values that would become one (an object that already has the mapped key, a UNIQUE
 * column that already holds the mapped value) throw: the transaction rolls back, nothing is half done.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const SWEEP_SKIP_TABLES = (t: string) => t === 'secrets' || t.startsWith('disk_') || t.startsWith('sqlite_');
// The erase's record and log tell what happened then (the mount a disk had when it was erased): history, neither moved
// with a rename nor counted as a path already under the new name (two old erases had refused the owner's "Shelf1").
// A rename refuses while an erase runs, so the live record is never needed under a new mount either.
export const SWEEP_SKIP_KEYS = new Set(['disks.rename', 'migrate', 'disks.erase', 'disks.eraseLog']);

export class PathCollision extends Error {
  constructor(public where: string) {
    super('name_taken');
  }
}

/** `s` with `from` replaced by `to` when `s` is `from` or under it; else `s` unchanged. */
export function mapPath(s: string, from: string, to: string): string {
  if (s === from) return to;
  if (s.startsWith(`${from}/`)) return to + s.slice(from.length);
  return s;
}

const under = (s: string, mount: string) => s === mount || s.startsWith(`${mount}/`);

/** A JSON value with every string and key under `from` mapped. Throws on a key that would land on another. */
function mapJson(v: unknown, from: string, to: string, where: string): { v: unknown; n: number } {
  if (typeof v === 'string') {
    const m = mapPath(v, from, to);
    return { v: m, n: m === v ? 0 : 1 };
  }
  if (Array.isArray(v)) {
    let n = 0;
    const out = v.map((x) => {
      const r = mapJson(x, from, to, where);
      n += r.n;
      return r.v;
    });
    return { v: out, n };
  }
  if (v && typeof v === 'object') {
    let n = 0;
    const out: Record<string, unknown> = {};
    const src = v as Record<string, unknown>;
    for (const [k, x] of Object.entries(src)) {
      const key = mapPath(k, from, to);
      if (key !== k) {
        n++;
        // The mapped key is already there (a record of a disk that once bore the new name): two values would become one.
        if (key in src || key in out) throw new PathCollision(where);
      } else if (key in out) throw new PathCollision(where);
      const r = mapJson(x, from, to, where);
      n += r.n;
      out[key] = r.v;
    }
    return { v: out, n };
  }
  return { v, n: 0 };
}

/** The value of a TEXT cell mapped: as JSON when it parses as an object, a list or a string, else as a plain string. */
export function mapCell(text: string, from: string, to: string, where = ''): { text: string; n: number } {
  let parsed: unknown;
  let json = false;
  const c = text.trimStart()[0];
  if (c === '{' || c === '[' || c === '"') {
    try {
      parsed = JSON.parse(text);
      json = true;
    } catch {
      /* a plain string that begins like JSON */
    }
  }
  if (json) {
    const r = mapJson(parsed, from, to, where);
    return r.n ? { text: JSON.stringify(r.v), n: r.n } : { text, n: 0 };
  }
  const m = mapPath(text, from, to);
  return { text: m, n: m === text ? 0 : 1 };
}

interface Column {
  table: string;
  column: string;
  /** How a row is named for the update: `rowid`, or the table's primary key columns (a table WITHOUT ROWID). */
  keys: string[];
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** Every TEXT column of every table the sweep walks (read now, so a table added later is covered). */
export function sweptColumns(db: DatabaseSync): Column[] {
  const tables = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as { name: string; sql: string | null }[]).filter((t) => !SWEEP_SKIP_TABLES(t.name));
  const out: Column[] = [];
  for (const t of tables) {
    const info = db.prepare(`PRAGMA table_info(${q(t.name)})`).all() as { name: string; type: string; pk: number }[];
    const withoutRowid = /WITHOUT\s+ROWID/i.test(t.sql ?? '');
    const keys = withoutRowid ? info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name) : ['rowid'];
    // TEXT, or a column with no declared type (SQLite then keeps whatever it is given).
    for (const c of info) if (/TEXT|CHAR|CLOB/i.test(c.type) || c.type === '') out.push({ table: t.name, column: c.name, keys });
  }
  return out;
}

export interface SweepResult {
  /** Values changed (a JSON value with several paths counts each path). */
  changed: number;
  /** Values already under the new mount before the sweep (a stale record of a disk that once bore that name). */
  alreadyThere: number;
  /** Where the values already under the new mount are (state key or table.column), for the log of a refusal. */
  alreadyWhere?: string[];
  /** Where: "table.column" or "state:<key>", with the count. Never a path. */
  where: { where: string; n: number }[];
}

/**
 * Moves every stored path under `from` to `to`. `dryRun`: the same work inside a transaction that is rolled back (a
 * collision still throws, so the tap can refuse before anything stops). Not dry, the caller runs it inside its own
 * transaction (`inTransaction`), together with its own record's change. Never waits: it is one synchronous step.
 */
export function rewritePaths(db: DatabaseSync, from: string, to: string, o: { dryRun?: boolean } = {}): SweepResult {
  if (o.dryRun) {
    db.exec('SAVEPOINT rename_dry');
    try {
      return sweep(db, from, to);
    } finally {
      db.exec('ROLLBACK TO rename_dry');
      db.exec('RELEASE rename_dry');
    }
  }
  return sweep(db, from, to);
}

function sweep(db: DatabaseSync, from: string, to: string): SweepResult {
  const res: SweepResult = { changed: 0, alreadyThere: 0, where: [] };
  // Organize's rows are a list of files it last saw, one per path. A row under the new name was left from when another
  // disk bore that name (no disk bears it now: the rename refuses a folder in its place), so it names no file; it is
  // dropped, not counted, or the real row moving onto the same path would collide (the owner's "Shelf1", Nov 26).
  const stale = db.prepare("DELETE FROM organize_items WHERE path = ? OR substr(path, 1, ?) = ?").run(to, to.length + 1, `${to}/`);
  if (Number(stale.changes)) res.where.push({ where: 'organize_items (rows under the new name, dropped)', n: Number(stale.changes) });
  // The last good look at each library disk is kept per library folder (stack.diskLooks): a look under the new name was
  // kept for a disk that bore it once and is gone (the copy target of a library move), and is a look at no disk now. It
  // is dropped, or the renamed disk's own look moving onto the same key would collide (the owner's fourth refusal).
  const looksRow = db.prepare("SELECT value AS v FROM state WHERE key = 'stack.diskLooks'").get() as { v?: unknown } | undefined;
  if (typeof looksRow?.v === 'string') {
    try {
      const looks = JSON.parse(looksRow.v) as Record<string, unknown>;
      const gone = Object.keys(looks).filter((k) => k === to || k.startsWith(`${to}/`));
      if (gone.length) {
        for (const k of gone) delete looks[k];
        db.prepare("UPDATE state SET value = ? WHERE key = 'stack.diskLooks'").run(JSON.stringify(looks));
        res.where.push({ where: 'state:stack.diskLooks (looks under the new name, dropped)', n: gone.length });
      }
    } catch {
      /* not JSON: left to the sweep */
    }
  }
  for (const col of sweptColumns(db)) {
    const keySel = col.keys.map((k, i) => `${q(k)} AS __k${i}`).join(', ');
    const isState = col.table === 'state';
    const rows = db.prepare(`SELECT ${keySel}, ${q(col.column)} AS v${isState ? ', key AS k' : ''} FROM ${q(col.table)} WHERE instr(${q(col.column)}, ?) > 0 OR instr(${q(col.column)}, ?) > 0`).all(from, to) as Record<string, unknown>[];
    for (const r of rows) {
      if (isState && SWEEP_SKIP_KEYS.has(String(r.k))) continue;
      const text = r.v;
      if (typeof text !== 'string') continue;
      const where = isState ? `state:${String(r.k)}` : `${col.table}.${col.column}`;
      const under = countUnder(text, to);
      res.alreadyThere += under;
      if (under && !res.alreadyWhere?.includes(where)) (res.alreadyWhere ??= []).push(where);
      if (!text.includes(from)) continue;
      const m = mapCell(text, from, to, where);
      if (!m.n) continue;
      try {
        db.prepare(`UPDATE ${q(col.table)} SET ${q(col.column)} = ? WHERE ${col.keys.map((k) => `${q(k)} = ?`).join(' AND ')}`).run(m.text, ...col.keys.map((_k, i) => r[`__k${i}`] as string | number));
      } catch (err) {
        // A UNIQUE column that already holds the mapped value: two rows would become one.
        if (/UNIQUE|constraint/i.test(String(err))) throw new PathCollision(where);
        throw err;
      }
      res.changed += m.n;
      const w = res.where.find((x) => x.where === where);
      if (w) w.n += m.n;
      else res.where.push({ where, n: m.n });
    }
  }
  return res;
}

/** How many strings or keys of a cell are under `mount` (as the sweep reads it). */
export function countUnder(text: string, mount: string): number {
  if (!text.includes(mount)) return 0;
  let n = 0;
  const walk = (v: unknown) => {
    if (typeof v === 'string') n += under(v, mount) ? 1 : 0;
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (n += under(k, mount) ? 1 : 0), walk(x);
  };
  const c = text.trimStart()[0];
  if (c === '{' || c === '[' || c === '"') {
    try {
      walk(JSON.parse(text));
      return n;
    } catch {
      /* plain */
    }
  }
  return under(text, mount) ? 1 : 0;
}

/**
 * For the report, "Stored paths under each library disk": per table and column (and per state key), the values that
 * begin with the mount (what the sweep moves) and those that only CONTAIN it somewhere (a log line, a URL with
 * %2FVolumes%2F…, a file:// link) — which the sweep does not move. Counts only: never a path, never a name.
 */
export function storedPathCounts(db: DatabaseSync, mount: string): { where: string; starts: number; contains: number }[] {
  const forms = [mount, encodeURIComponent(mount), `file://${encodeURI(mount)}`];
  const out: { where: string; starts: number; contains: number }[] = [];
  for (const col of sweptColumns(db)) {
    const isState = col.table === 'state';
    const cond = forms.map(() => `instr(${q(col.column)}, ?) > 0`).join(' OR ');
    const rows = db.prepare(`SELECT ${q(col.column)} AS v${isState ? ', key AS k' : ''} FROM ${q(col.table)} WHERE ${cond}`).all(...forms) as { v: unknown; k?: string }[];
    for (const r of rows) {
      if (typeof r.v !== 'string') continue;
      if (isState && SWEEP_SKIP_KEYS.has(String(r.k))) continue;
      const where = isState ? `state:${r.k}` : `${col.table}.${col.column}`;
      const starts = countUnder(r.v, mount);
      // "Contains": the mount appears in a form or a place the sweep does not move.
      const raw = forms.reduce((n, f) => n + r.v!.toString().split(f).length - 1, 0);
      const contains = Math.max(0, raw - starts);
      if (!starts && !contains) continue;
      const w = out.find((x) => x.where === where);
      if (w) (w.starts += starts), (w.contains += contains);
      else out.push({ where, starts, contains });
    }
  }
  return out;
}

/**
 * For the report: stored values that begin with /Volumes/<name> for a name no mounted disk bears now, per name and
 * place (state key or table.column), with the sweep's own reading (strings and keys at any depth). These are what a
 * rename to that name would find "already there". Skipped keys (history) are left out as the sweep leaves them.
 */
export function storedOtherMounts(db: DatabaseSync, mounts: string[]): { name: string; where: string; n: number }[] {
  const out: { name: string; where: string; n: number }[] = [];
  const add = (name: string, where: string) => {
    const w = out.find((x) => x.name === name && x.where === where);
    if (w) w.n++;
    else out.push({ name, where, n: 1 });
  };
  const look = (v: string, where: string) => {
    const m = /^\/Volumes\/([^/]+)/.exec(v);
    if (m && !mounts.includes(`/Volumes/${m[1]}`)) add(m[1], where);
  };
  for (const col of sweptColumns(db)) {
    const isState = col.table === 'state';
    const rows = db.prepare(`SELECT ${q(col.column)} AS v${isState ? ', key AS k' : ''} FROM ${q(col.table)} WHERE instr(${q(col.column)}, '/Volumes/') > 0`).all() as { v: unknown; k?: string }[];
    for (const r of rows) {
      if (typeof r.v !== 'string') continue;
      if (isState && SWEEP_SKIP_KEYS.has(String(r.k))) continue;
      const where = isState ? `state:${r.k}` : `${col.table}.${col.column}`;
      const walk = (x: unknown) => {
        if (typeof x === 'string') look(x, where);
        else if (Array.isArray(x)) x.forEach(walk);
        else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) (look(k, where), walk(y));
      };
      const c = r.v.trimStart()[0];
      let parsed = false;
      if (c === '{' || c === '[' || c === '"') {
        try {
          walk(JSON.parse(r.v));
          parsed = true;
        } catch {
          /* plain */
        }
      }
      if (!parsed) look(r.v, where);
    }
  }
  return out;
}

/**
 * The two files that say which volume each library folder is (`stack/library-disk.json` `{root, uuid}`,
 * `stack/extra-disks.json` `{<root>: uuid}`): roots and keys mapped, the volume id kept. Written to a temp name and
 * renamed into place. Idempotent (only what is still under `from` changes). Answers whether anything changed.
 */
export function mapIdentityFiles(stackDir: string, from: string, to: string): boolean {
  let changed = false;
  const write = (file: string, v: unknown) => {
    const tmp = `${file}.rename-tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v));
    fs.renameSync(tmp, file);
    changed = true;
  };
  const main = path.join(stackDir, 'library-disk.json');
  try {
    const j = JSON.parse(fs.readFileSync(main, 'utf8')) as { root?: string; uuid?: string };
    if (typeof j.root === 'string' && mapPath(j.root, from, to) !== j.root) write(main, { ...j, root: mapPath(j.root, from, to) });
  } catch {
    /* none on file */
  }
  const extra = path.join(stackDir, 'extra-disks.json');
  try {
    const j = JSON.parse(fs.readFileSync(extra, 'utf8')) as Record<string, string>;
    if (Object.keys(j).some((k) => mapPath(k, from, to) !== k)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(j)) {
        const key = mapPath(k, from, to);
        if (key !== k && key in j) continue; // the stale one under the new name gives way to the disk on file
        out[key] = v;
      }
      write(extra, out);
    }
  } catch {
    /* none on file */
  }
  return changed;
}

/** The page answers kept for a slow engine (`data/kept/*`): a cache, read again on the next page. */
export function emptyKept(dataDir: string): void {
  const dir = path.join(dataDir, 'kept');
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) fs.rmSync(path.join(dir, n), { force: true, recursive: true });
}
