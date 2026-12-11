import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveMacLines, moveSection } from '../src/system/movelines.ts';
import { AFTER_KEY, MANIFEST_KEY, MOVE_HOLD, PREPARE_KEY } from '../src/system/movemac.ts';

const getter = (o: Record<string, unknown>) => <T,>(k: string) => (o[k] as T) ?? null;
const H = 3_600_000;

test('State now marks a handed-over Mac whose engines run', () => {
  const get = getter({ [PREPARE_KEY]: { phase: 'ready', phaseAt: 0, handedOver: { uuid: 'X', at: 0 } } });
  const [line] = moveMacLines({ get, now: 60_000, holds: [MOVE_HOLD], enginesUp: true, handedOverPage: true });
  assert.match(line.broken!.join(), /engines run on this Mac/);
  const [calm] = moveMacLines({ get, now: 60_000, holds: [MOVE_HOLD], enginesUp: false, handedOverPage: true });
  assert.deepEqual(calm.broken, []);
});

test('State now marks the engines held for a move that is not running', () => {
  const [line] = moveMacLines({ get: getter({}), now: 0, holds: [MOVE_HOLD], enginesUp: false });
  assert.match(line.broken!.join(), /held for the move to a new Mac, which is idle/);
});

test('State now marks after-move checks stuck for more than an hour, and not before', () => {
  const after = { phase: 'checking', arrivedAt: 0, manifestAt: 1, lastRound: 2 * H - 60_000, checks: { disks: { status: 'passed' }, torrents: { status: 'not_yet', code: 'loading' } } };
  const early = moveMacLines({ get: getter({ [AFTER_KEY]: { ...after, lastRound: H / 2 } }), now: H / 2, holds: [], enginesUp: true });
  assert.deepEqual(early[0].broken, []);
  const [line] = moveMacLines({ get: getter({ [AFTER_KEY]: after }), now: 2 * H, holds: [], enginesUp: true });
  assert.match(line.broken!.join(), /after-move checks stuck: engines, torrents, titles, plex not passed 120 minutes/);
});

test('the hourly rounds once the essential checks passed are no "made no round" in State now', () => {
  const passed = { status: 'passed' };
  const after = { phase: 'checking', arrivedAt: 0, manifestAt: 1, lastRound: H, checks: { disks: passed, engines: passed, torrents: passed, titles: passed, plex: passed, tvs: { status: 'not_yet' } } };
  const [calm] = moveMacLines({ get: getter({ [AFTER_KEY]: after }), now: H + 42 * 60_000, holds: [], enginesUp: true });
  assert.deepEqual(calm.broken, []);
  const [late] = moveMacLines({ get: getter({ [AFTER_KEY]: after }), now: H + 80 * 60_000, holds: [], enginesUp: true });
  assert.match(late.broken!.join(), /made no round for 80 minutes/);
  // While the essential checks are open the rounds run every minute: 20 minutes without one is marked.
  const open = { ...after, checks: { ...after.checks, plex: { status: 'not_yet' } } };
  const [quiet] = moveMacLines({ get: getter({ [AFTER_KEY]: open }), now: H + 20 * 60_000, holds: [], enginesUp: true });
  assert.match(quiet.broken!.join(), /made no round for 20 minutes/);
});
