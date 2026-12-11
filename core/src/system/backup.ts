import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { Db } from '../db.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import { DATA_DIR } from '../config.ts';
import { configDir } from '../stack/layout.ts';
import { viewingHold } from './viewing.ts';

/**
 * Weekly backup of everything that would be tedious to set up again: CineHarbor's own database
 * (settings, secrets, history) and the Sonarr / Radarr / Prowlarr databases (shows, movies, indexers,
 * history), using their own backup command. Kept on the Mac's disk (not the library disk), last 8.
 */

export const BACKUP_DIR = path.join(DATA_DIR, '..', 'backups');
const KEEP = 8;
const DAY = 24 * 3_600_000;
const WEEK = 7 * DAY;
/** When the last backup with every part in it was made (a run where an engine did not answer does not count). */
const LAST_COMPLETE = 'backup.lastComplete';
/** What a backup holds when nothing failed. */
const PARTS = ['cineharbor.db', 'sonarr.zip', 'radarr.zip', 'prowlarr.zip'];

export interface BackupResult {
  at: string;
  dir: string;
  files: string[];
  errors: string[];
  /** Every part is in it (older records have no such field: no errors means complete). */
  complete?: boolean;
}

/**
 * Whether the weekly backup should run now: a week after the last complete one. A run that missed a part
 * (the engines stopped, one not answering) is tried again, but at most once a day.
 */
export function backupDue(state: Pick<StateStore, 'get'>, now = Date.now()): boolean {
  const last = state.get<BackupResult>('backup.last');
  const complete = lastComplete(state);
  if (complete && now - Date.parse(complete) < WEEK) return false;
  return !last || now - Date.parse(last.at) >= DAY;
}

function lastComplete(state: Pick<StateStore, 'get'>): string | null {
  const last = state.get<BackupResult>('backup.last');
  return state.get<string>(LAST_COMPLETE) ?? (last && !last.errors?.length ? last.at : null);
}

/**
 * The weekly backup asks Sonarr, Radarr and Prowlarr for their own backups (disk work on the Mac): during a
 * viewing it waits for its next check (6 hours later). Never once the last complete backup is 8 days old,
 * so it is at most a day late; nor when there has never been a complete one (nothing to lean on).
 */
export function backupWaitsForViewing(state: Pick<StateStore, 'get'>, viewing: boolean, now = Date.now()): boolean {
  if (!viewing) return false;
  const complete = lastComplete(state);
  return !!complete && now - Date.parse(complete) < WEEK + DAY;
}

/** One backup at a time: a second press (or the weekly check) while one runs gets that one's result. */
let running: Promise<BackupResult> | null = null;

function newestZip(dir: string, since: number): string | null {
  let best: { p: string; t: number } | null = null;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.zip')) {
        const t = fs.statSync(p).mtimeMs;
        if (t >= since && (!best || t > best.t)) best = { p, t };
      }
    }
  };
  try {
    walk(dir);
  } catch {
    return null;
  }
  return (best as { p: string } | null)?.p ?? null;
}

/** Removes the `move.*` records from a copied database (a copy that is no database, as in tests, is left as it is). */
function dropMoveRecords(file: string): void {
  let copy: DatabaseSync | null = null;
  try {
    copy = new DatabaseSync(file);
    copy.exec("DELETE FROM state WHERE key LIKE 'move.%'");
  } catch {
    /* not a database with a state table: nothing of a move in it */
  } finally {
    copy?.close();
  }
}

export function runBackup(db: Db, stack: StackManager, state: StateStore, log: (m: string) => void): Promise<BackupResult> {
  running ??= backUp(db, stack, state, log).finally(() => (running = null));
  return running;
}

async function backUp(db: Db, stack: StackManager, state: StateStore, log: (m: string) => void): Promise<BackupResult> {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const dir = path.join(BACKUP_DIR, stamp);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files: string[] = [];
  const errors: string[] = [];

  // CineHarbor: a consistent copy of the live database.
  try {
    const file = path.join(dir, 'cineharbor.db');
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    // The move to a new Mac's records stay out of the copy: a restore must never start a handover or an arrival.
    dropMoveRecords(file);
    fs.chmodSync(file, 0o600);
    files.push('cineharbor.db');
  } catch (err) {
    errors.push(`cineharbor: ${err instanceof Error ? err.message : err}`);
  }

  // Sonarr / Radarr / Prowlarr: ask each for a backup, then copy the zip it wrote.
  const e = stack.engines();
  for (const [name, client] of [['sonarr', e.sonarr], ['radarr', e.radarr], ['prowlarr', e.prowlarr]] as const) {
    const since = Date.now() - 5_000;
    try {
      await client.post('/command', { name: 'Backup' });
      let zip: string | null = null;
      for (let i = 0; i < 30 && !zip; i++) {
        await new Promise((r) => setTimeout(r, 2_000));
        zip = newestZip(path.join(configDir(name), 'Backups'), since);
      }
      if (!zip) throw new Error('no backup file appeared');
      await new Promise((r) => setTimeout(r, 2_000)); // let it finish writing
      fs.copyFileSync(zip, path.join(dir, `${name}.zip`));
      files.push(`${name}.zip`);
    } catch (err) {
      errors.push(`${name}: ${err instanceof Error ? err.message : err}`);
    }
  }

  // Keep the last few, and always the newest one with every part: runs while the engines were stopped
  // (or not answering) must not push the last good backup out.
  const all = fs.readdirSync(BACKUP_DIR).filter((n) => fs.statSync(path.join(BACKUP_DIR, n)).isDirectory()).sort();
  const good = all.filter((n) => PARTS.every((f) => fs.existsSync(path.join(BACKUP_DIR, n, f)))).pop();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) if (old !== good) fs.rmSync(path.join(BACKUP_DIR, old), { recursive: true, force: true });

  const result: BackupResult = { at: new Date().toISOString(), dir, files, errors, complete: errors.length === 0 };
  state.set('backup.last', result);
  if (result.complete) state.set(LAST_COMPLETE, result.at);
  log(`Backup: ${files.join(', ') || 'nothing'} → ${dir}${errors.length ? ` (problems: ${errors.join('; ')})` : ''}`);
  return result;
}

/** One check of the weekly backup (every 6 hours): a backup when one is due. */
export async function weeklyBackupCheck(db: Db, stack: StackManager, settings: SettingsStore, state: StateStore, log: (m: string) => void, now = Date.now()) {
  if (!settings.get().setupComplete || (await stack.status()).phase !== 'ready') return;
  if (!backupDue(state, now)) return;
  if (backupWaitsForViewing(state, viewingHold(state, settings, now), now)) return log('Weekly backup: waits, someone is watching');
  await runBackup(db, stack, state, log).catch((err) => log(`Backup failed: ${err instanceof Error ? err.message : err}`));
}

export function startWeeklyBackup(db: Db, stack: StackManager, settings: SettingsStore, state: StateStore, log: (m: string) => void) {
  // (A Docker that does not answer must not become an unhandled rejection: it would stop Core.)
  const check = () => weeklyBackupCheck(db, stack, settings, state, log).catch(() => {});
  const first = setTimeout(() => void check(), 15 * 60_000);
  const id = setInterval(() => void check(), 6 * 3_600_000);
  return () => (clearTimeout(first), clearInterval(id));
}
