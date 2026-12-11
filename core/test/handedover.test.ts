import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { buildHandedOver } from '../src/system/handedover.ts';
import { PREPARE_KEY, type PrepareState } from '../src/system/movemac.ts';
import { helperContainers, useSitesForTest } from '../src/sites/index.ts';

const OLD = 'AAAAAAAA-1111-2222-3333-444444444444';

function setup(prepare: PrepareState) {
  const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ho-')), 'cineharbor.db'));
  new StateStore(db).set(PREPARE_KEY, prepare);
  const w = { stopped: [] as string[], restarts: 0 };
  const deps = {
    db,
    docker: async (args: string[]) => {
      if (args[0] === 'stop') w.stopped.push(args[3]);
      return '';
    },
    uuid: async () => OLD,
    restart: () => void w.restarts++,
    log: () => {},
  };
  return { db, w, deps };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('a handed-over Mac serves its page with the handover, and the first start after the preparation keeps the outside link', async () => {
  const { db, w, deps } = setup({ phase: 'ready', handedOver: { uuid: OLD, at: 42 }, restartAsked: 42 });
  const { app, stop } = await buildHandedOver(deps);
  await settle();
  const s = (await app.inject('/api/settings')).json() as { handedOver: { at: number } };
  assert.equal(s.handedOver.at, 42);
  // (Whatever helper programs the build's private sites have; none with no site.)
  const helpers = helperContainers();
  assert.deepEqual(w.stopped, helpers, "the sites' helpers stop; the outside link stays for an undo from away");
  assert.equal((await app.inject('/api/library')).statusCode, 404, 'nothing else of Core answers');
  stop();
  await app.close();
  // The next start (a login after Migration Assistant, a restart of the Mac) stops the outside link too.
  const again = await buildHandedOver(deps);
  await settle();
  assert.deepEqual(w.stopped, [...helpers, ...helpers, 'cineharbor-cloudflared']);
  again.stop();
  await again.app.close();
  db.close();
});

test('"Undo the move" on the handed-over page clears the mark and restarts Core', async () => {
  const { db, w, deps } = setup({ phase: 'ready', handedOver: { uuid: OLD, at: 42 }, pausedAt: 'P1' });
  const { app, stop } = await buildHandedOver(deps);
  const r = await app.inject({ method: 'POST', url: '/api/move-mac/undo' });
  assert.equal(r.statusCode, 200);
  const p = new StateStore(db).get<PrepareState>(PREPARE_KEY)!;
  assert.equal(p.phase, 'undoing');
  assert.equal(p.handedOver, undefined);
  await new Promise((res) => setTimeout(res, 1_100));
  assert.equal(w.restarts, 1);
  assert.equal((await app.inject({ method: 'POST', url: '/api/move-mac/undo' })).statusCode, 409);
  stop();
  await app.close();
  db.close();
});

test('the menu bar icon of a handed-over Mac says that CineHarbor now runs on another computer, not that all is well', async () => {
  const { db, deps } = setup({ phase: 'ready', handedOver: { uuid: OLD, at: 42 } });
  const { app, stop } = await buildHandedOver(deps);
  const r = await app.inject('/api/menubar');
  assert.equal(r.statusCode, 200);
  const a = r.json() as { level: string; line: string; report: string };
  assert.equal(a.level, 'look');
  assert.equal(a.report, 'off');
  assert.ok(a.line.length > 0);
  stop();
  await app.close();
  db.close();
});

test("a handed-over Mac stops the helper containers of the build's private sites, and only the outside link with no site", async () => {
  for (const [list, want] of [
    [[], ['cineharbor-cloudflared']],
    [[{ id: 'one', helperContainers: ['cineharbor-helper-a'] }, { id: 'two' }, { id: 'three', helperContainers: ['cineharbor-helper-b'] }], ['cineharbor-helper-a', 'cineharbor-helper-b', 'cineharbor-cloudflared']],
  ] as const) {
    const back = useSitesForTest(list as never);
    const { db, w, deps } = setup({ phase: 'ready', handedOver: { uuid: OLD, at: 42 } });
    try {
      const { app, stop } = await buildHandedOver(deps);
      await settle();
      assert.deepEqual(w.stopped, want);
      stop();
      await app.close();
    } finally {
      back();
      db.close();
    }
  }
});
