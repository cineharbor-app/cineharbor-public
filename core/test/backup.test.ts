import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Backups go next to the data folder: a fresh temp one.
process.env.CINEHARBOR_DATA_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-backup-')), 'data');
const { runBackup, backupDue, BACKUP_DIR } = await import('../src/system/backup.ts');

const mkState = () => {
  const m = new Map<string, unknown>();
  return { get: <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null), set: (k: string, v: unknown) => void m.set(k, v) };
};
/** SQLite's "VACUUM INTO '<file>'" in place of the real database: just writes the file. */
const db = { exec: (sql: string) => fs.writeFileSync(/INTO '(.*)'$/.exec(sql)![1].replace(/''/g, "'"), 'db') };
/** Engines that are stopped (held): every backup request fails. */
function stoppedEngines() {
  const asked: string[] = [];
  const client = (name: string) => ({
    post: async () => {
      asked.push(name);
      throw new Error('connect ECONNREFUSED');
    },
  });
  return { stack: { engines: () => ({ sonarr: client('sonarr'), radarr: client('radarr'), prowlarr: client('prowlarr') }) }, asked };
}

test('a backup whose engine parts all failed does not count as the week\'s backup', async () => {
  const state = mkState();
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
  state.set('backup.lastComplete', eightDaysAgo);
  const r = await runBackup(db as never, stoppedEngines().stack as never, state as never, () => {});
  assert.equal(r.complete, false);
  assert.equal(state.get<string>('backup.lastComplete'), eightDaysAgo, 'the last complete backup is still the old one');
  // Not again within the day (nothing would change while the engines are stopped), but the next day yes.
  assert.equal(backupDue(state as never), false);
  assert.equal(backupDue(state as never, Date.now() + 25 * 3_600_000), true);
});

test('a complete backup counts for a week; an older record with no errors counts too', () => {
  const state = mkState();
  state.set('backup.last', { at: new Date().toISOString(), dir: '', files: [], errors: [] });
  assert.equal(backupDue(state as never), false);
  assert.equal(backupDue(state as never, Date.now() + 8 * 86_400_000), true);
  assert.equal(backupDue(mkState() as never), true, 'never backed up');
});

test('backups made while the engines were stopped never push out the last one with every part', async () => {
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  const good = path.join(BACKUP_DIR, '2026-01-01-00-00');
  fs.mkdirSync(good, { recursive: true });
  for (const f of ['cineharbor.db', 'sonarr.zip', 'radarr.zip', 'prowlarr.zip']) fs.writeFileSync(path.join(good, f), 'x');
  for (let i = 1; i <= 8; i++) fs.mkdirSync(path.join(BACKUP_DIR, `2026-02-0${i}-00-00`), { recursive: true });
  await runBackup(db as never, stoppedEngines().stack as never, mkState() as never, () => {});
  const left = fs.readdirSync(BACKUP_DIR).sort();
  assert.ok(left.includes('2026-01-01-00-00'), 'the last complete backup is kept');
  assert.ok(!left.includes('2026-02-01-00-00'), 'the oldest partial one goes');
  assert.equal(left.length, 9);
});

test('pressing "Back up now" while a backup runs does not start a second one', async () => {
  const { stack, asked } = stoppedEngines();
  const state = mkState();
  const [a, b] = await Promise.all([runBackup(db as never, stack as never, state as never, () => {}), runBackup(db as never, stack as never, state as never, () => {})]);
  assert.equal(a, b);
  assert.deepEqual(asked, ['sonarr', 'radarr', 'prowlarr']);
});

test('the weekly backup skips its round during a viewing, but never when the last complete backup is eight days old', async () => {
  const { weeklyBackupCheck } = await import('../src/system/backup.ts');
  const now = Date.now();
  const day = 86_400_000;
  const settings = { get: () => ({ setupComplete: true }) };
  const round = async (o: { lastComplete: number; watching: boolean }) => {
    const state = mkState();
    state.set('backup.lastComplete', new Date(o.lastComplete).toISOString());
    if (o.watching) state.set('viewing.state', { on: true, since: now - 3_600_000 });
    const { stack, asked } = stoppedEngines();
    const logs: string[] = [];
    await weeklyBackupCheck(db as never, { ...stack, status: async () => ({ phase: 'ready' }) } as never, settings as never, state as never, (m) => void logs.push(m), now);
    return { asked, logs };
  };
  // Due (seven and a half days since the last one), somebody watching: this round is skipped, and it says so.
  const held = await round({ lastComplete: now - 7.5 * day, watching: true });
  assert.deepEqual(held.asked, [], 'no engine was asked for a backup');
  assert.match(held.logs.join('\n'), /Weekly backup: waits, someone is watching/);
  // The same with nobody watching: it runs.
  assert.deepEqual((await round({ lastComplete: now - 7.5 * day, watching: false })).asked, ['sonarr', 'radarr', 'prowlarr']);
  // Eight days since the last complete one: it runs even during a viewing (never more than a day late).
  assert.deepEqual((await round({ lastComplete: now - 8 * day, watching: true })).asked, ['sonarr', 'radarr', 'prowlarr']);
});

test('the weekly backup with no complete backup ever runs during a viewing', async () => {
  const { weeklyBackupCheck, backupWaitsForViewing } = await import('../src/system/backup.ts');
  const now = Date.now();
  const state = mkState();
  state.set('viewing.state', { on: true, since: now - 3_600_000 });
  assert.equal(backupWaitsForViewing(state as never, true, now), false);
  const { stack, asked } = stoppedEngines();
  await weeklyBackupCheck(db as never, { ...stack, status: async () => ({ phase: 'ready' }) } as never, { get: () => ({ setupComplete: true }) } as never, state as never, () => {}, now);
  assert.deepEqual(asked, ['sonarr', 'radarr', 'prowlarr']);
});

test('the backup\'s copy of the database holds no record of a move to a new Mac (a restore never starts one)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const real = new DatabaseSync(':memory:');
  real.exec("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT); INSERT INTO state VALUES ('move.prepare', '{}'), ('move.manifest', '{}'), ('other', '1')");
  // (An earlier test of this minute left a stand-in file where the copy goes: SQLite does not write over a file.)
  fs.rmSync(BACKUP_DIR, { recursive: true, force: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const r = await runBackup(real as never, stoppedEngines().stack as never, mkState() as never, () => {});
  const copy = new DatabaseSync(path.join(r.dir, 'cineharbor.db'));
  const keys = (copy.prepare('SELECT key FROM state ORDER BY key').all() as { key: string }[]).map((x) => x.key);
  copy.close();
  real.close();
  assert.deepEqual(keys, ['other']);
});
