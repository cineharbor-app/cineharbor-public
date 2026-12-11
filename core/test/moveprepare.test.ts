import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MovePrepare,
  MOVE_HOLD,
  PREPARE_KEY,
  MANIFEST_KEY,
  AFTER_KEY,
  TROUBLE_LIMIT_MS,
  parseHardwareUuid,
  startMode,
  arrive,
  undoHandover,
  movePausing,
  countResumeFiles,
  needsHardwareId,
  helpersHeldByMove,
  type PrepareState,
  type MoveManifest,
  type Counts,
} from '../src/system/movemac.ts';

const OLD = 'AAAAAAAA-1111-2222-3333-444444444444';
const NEW = 'BBBBBBBB-5555-6666-7777-888888888888';

/** Ticks until the phase stops moving (or `n` ticks). */
async function run(m: MovePrepare, n = 12) {
  for (let i = 0; i < n; i++) {
    const before = JSON.stringify(m.get());
    await m.tick();
    if (JSON.stringify(m.get()) === before) break;
  }
}

test('the hardware id is read from ioreg and from system_profiler, and nothing else passes for one', () => {
  assert.equal(parseHardwareUuid(`    "IOPlatformUUID" = "${OLD.toLowerCase()}"\n`), OLD);
  assert.equal(parseHardwareUuid(`      Hardware UUID: ${NEW}\n`), NEW);
  assert.equal(parseHardwareUuid('"IOPlatformSerialNumber" = "C02XYZ"'), null);
  assert.equal(parseHardwareUuid(''), null);
});

test('the start: the same Mac with the mark serves only the handed-over page, another Mac is the arrival', () => {
  const prepare: PrepareState = { phase: 'ready', handedOver: { uuid: OLD, at: 1 } };
  const manifest = { at: 5, uuid: OLD } as MoveManifest;
  assert.equal(startMode({ prepare, manifest, after: null, uuid: OLD, holds: [MOVE_HOLD] }), 'handed_over');
  assert.equal(startMode({ prepare, manifest, after: null, uuid: OLD.toLowerCase(), holds: [] }), 'handed_over');
  assert.equal(startMode({ prepare, manifest, after: null, uuid: null, holds: [] }), 'handed_over', 'not known which Mac: stay handed over');
  assert.equal(startMode({ prepare, manifest, after: null, uuid: NEW, holds: [MOVE_HOLD] }), 'arrive');
  // An arrival cut off by a restart (checks saved, hold still on file) is finished at the next start.
  assert.equal(startMode({ prepare: { phase: 'idle' }, manifest, after: { manifestAt: 5 }, uuid: NEW, holds: [MOVE_HOLD] }), 'arrive');
  assert.equal(startMode({ prepare: { phase: 'idle' }, manifest, after: { manifestAt: 5 }, uuid: NEW, holds: [] }), 'normal');
  assert.equal(startMode({ prepare: { phase: 'backup' }, manifest, after: null, uuid: OLD, holds: [] }), 'normal');
  assert.equal(startMode({ prepare: null, manifest: null, after: null, uuid: NEW, holds: [] }), 'normal');
});

test('the arrival lets go of only its own hold, ends the preparation and forgets where TVs reached the old Mac', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-'));
  const file = path.join(dir, 'holds.json');
  fs.writeFileSync(file, JSON.stringify([MOVE_HOLD, 'stop_everything']));
  const mem = new Map<string, unknown>([
    [PREPARE_KEY, { phase: 'ready', handedOver: { uuid: OLD, at: 1 } }],
    [MANIFEST_KEY, { at: 5, uuid: OLD }],
    ['tv.serverAddresses', { p1: '10.0.0.5' }],
  ]);
  const state = { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  arrive({ state, holdsFile: file, log: () => {}, now: 99 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ['stop_everything']);
  assert.deepEqual(mem.get(PREPARE_KEY), { phase: 'idle' });
  assert.equal(mem.get('tv.serverAddresses'), null);
  assert.deepEqual(mem.get(AFTER_KEY), { phase: 'checking', arrivedAt: 99, manifestAt: 5, checks: {} });
  // Again (a start cut off after it): the checks' record is kept as it is.
  mem.set(AFTER_KEY, { phase: 'checking', arrivedAt: 99, manifestAt: 5, checks: { disks: { status: 'passed' } } });
  arrive({ state, holdsFile: file, log: () => {}, now: 200 });
  assert.equal((mem.get(AFTER_KEY) as { arrivedAt: number }).arrivedAt, 99);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('"Undo the move" on a handed-over Mac clears the mark and leaves the undo to the full Core', () => {
  const mem = new Map<string, unknown>([[PREPARE_KEY, { phase: 'ready', handedOver: { uuid: OLD, at: 1 }, restartAsked: 1, pausedAt: 'P1' }]]);
  const state = { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  assert.equal(undoHandover(state, 7), true);
  assert.deepEqual(mem.get(PREPARE_KEY), { phase: 'undoing', phaseAt: 7, pausedAt: 'P1' });
  assert.equal(undoHandover(state, 8), false, 'only from ready');
});

test('the move owns the pause while it prepares and, on the new Mac, until its checks resumed it', () => {
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'P1' }], [PREPARE_KEY, { phase: 'backup', pausedAt: 'P1' }]]);
  const get = <T,>(k: string) => (mem.get(k) as T) ?? null;
  assert.equal(movePausing(get), true);
  mem.set(PREPARE_KEY, { phase: 'idle' });
  mem.set(MANIFEST_KEY, { pausedAt: 'P1' });
  mem.set(AFTER_KEY, { phase: 'checking', arrivedAt: Date.now() });
  assert.equal(movePausing(get), true);
  mem.set(AFTER_KEY, { phase: 'checking', arrivedAt: Date.now(), pauseResumed: 1 });
  assert.equal(movePausing(get), false);
  mem.set(AFTER_KEY, { phase: 'checking', arrivedAt: Date.now() });
  mem.set('downloads.paused', { at: 'OWNER' });
  assert.equal(movePausing(get), false, 'a pause the owner made is his');
});

test('qBittorrent\'s saved torrents are counted in its BT_backup folder, wherever under its config it is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-'));
  assert.equal(countResumeFiles(dir), null);
  const bt = path.join(dir, 'qBittorrent', 'BT_backup');
  fs.mkdirSync(bt, { recursive: true });
  for (const n of ['a.fastresume', 'a.torrent', 'b.fastresume']) fs.writeFileSync(path.join(bt, n), '');
  assert.equal(countResumeFiles(dir), 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a failed preparation holds the pause without promising to end it', async () => {
  const { pauseEndsItself } = await import('../src/engines/pause.ts');
  const mem = new Map<string, unknown>([['downloads.paused', { at: 'P1' }], [PREPARE_KEY, { phase: 'failed', pausedAt: 'P1' }]]);
  const state = { get: <T,>(k: string) => (mem.get(k) as T) ?? null };
  assert.equal(pauseEndsItself(state as never), false);
  mem.set(PREPARE_KEY, { phase: 'backup', pausedAt: 'P1' });
  assert.equal(pauseEndsItself(state as never), true);
});

test('the hardware id is asked only when a move was prepared', () => {
  assert.equal(needsHardwareId({ prepare: null, manifest: null }), false);
  assert.equal(needsHardwareId({ prepare: { phase: 'backup' }, manifest: null }), false);
  assert.equal(needsHardwareId({ prepare: { phase: 'ready' }, manifest: null }), true);
  assert.equal(needsHardwareId({ prepare: { phase: 'idle' }, manifest: { at: 1 } as MoveManifest }), true);
});

test("a site's helper program is not started at a start while the move stopped it", async () => {
  // The mark is stored under the name the installed site gives it (its stored bytes), the neutral one with no site.
  const { names, useSitesForTest } = await import('../src/sites/index.ts');
  const mark = names().helperStopped;
  assert.equal(helpersHeldByMove({ phase: 'failed', [mark]: true }), true);
  assert.equal(helpersHeldByMove({ phase: 'idle', [mark]: true }), false);
  assert.equal(helpersHeldByMove({ phase: 'failed' }), false);
  assert.equal(helpersHeldByMove(null), false);
  const back = useSitesForTest([]);
  try {
    assert.equal(names().helperStopped, 'helperStopped');
    assert.equal(helpersHeldByMove({ phase: 'failed', helperStopped: true }), true);
  } finally {
    back();
  }
});
