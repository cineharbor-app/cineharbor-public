import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CINEHARBOR_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bindfb-')) + '/data';
const { StackManager } = await import('../src/stack/manager.ts');
const { bindsStartFailed, longBindsWanted, BINDS_KEY } = await import('../src/system/placementstage.ts');

/**
 * A start that wrote the long form and failed with these words, the manager's hook wired to the binds' record as Core
 * wires it (server.ts): the record it leaves, from an apply that was on its first try.
 */
async function failWith(msg: string) {
  const settings = { get: () => ({ libraryRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bindfb-main-')), libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as never as Record<string, any>;
  sm.setHolds([]);
  sm.retryAfterMs = 10 * 60_000;
  const mem = new Map<string, unknown>([[BINDS_KEY, { phase: 'applying', since: 1, tries: 1 }]]);
  const st = { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let told = false;
  sm.longBindsFailed = (why: string, ...rest: unknown[]) => {
    told = true;
    (bindsStartFailed as (...a: unknown[]) => void)(st, why, 5, ...rest);
  };
  sm.doApply = async () => {
    sm.startLong = true;
    throw new Error(msg);
  };
  sm.apply();
  await sm.running?.catch(() => {});
  return { told, st, record: mem.get(BINDS_KEY) as { phase: string; tries: number } };
}

test('a long-form start that fails, in any words and for any cause, falls back to the short form and uses up one of the three tries', async () => {
  const cmd = 'docker compose -f /x/stack/compose.json up -d --remove-orphans --wait --wait-timeout 300 failed (1):';
  const cases = [
    `${cmd} Error response from daemon: invalid mount config for type "bind": bind source path does not exist`,
    `${cmd} container cineharbor-sonarr exited (1)`,
    `${cmd} Error response from daemon: error while creating source path '/Volumes/Big/CineHarbor': no such file or directory`,
    `${cmd} dependency failed to start: container cineharbor-qbittorrent is unhealthy`,
    // Nov 27: the host stalled for 17 minutes during the apply, and the start ended in the VPN's words.
    'vpn_connect_failed',
  ];
  for (const msg of cases) {
    const { told, st, record } = await failWith(msg);
    assert.ok(told, `falls back whatever the words: ${msg}`);
    assert.equal(longBindsWanted(st.get), false, `the next start writes the short form: ${msg}`);
    assert.deepEqual([record.phase, record.tries], ['failed', 1], `the try is used up: ${msg}`);
  }
});

test('every start begins with nothing of a long form behind it: one that ends early leaves no mark for the next failure', async () => {
  const settings = { get: () => ({ libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as never as Record<string, any>;
  sm.startLong = true;
  // A start that ends before it writes any compose file (here: no library yet) clears the mark at its top.
  await sm.doApply().catch(() => {});
  assert.equal(sm.startLong, false);
});

// 4 December 2026, the owner's Mac after a restart: the Mac had no internet for its first minute, the VPN could not
// connect, the start ended "vpn_connect_failed", and the long form was blamed: the engines ran with the short form and
// were to be started again half an hour later only to try the long form once more.
test('a start that ends in the VPN not connecting while the Mac has no internet does not blame the library binds', async () => {
  const { offlineNear } = await import('../src/system/macnet.ts');
  const now = 10_000_000;
  const mem = new Map<string, unknown>([[BINDS_KEY, { phase: 'applying', since: 1, tries: 1 }]]);
  const st = { get: <T,>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  assert.equal(bindsStartFailed(st, 'vpn_connect_failed', now, true), 'offline');
  assert.equal(longBindsWanted(st.get), true, 'the next start keeps the long form');
  assert.equal((mem.get(BINDS_KEY) as { tries: number }).tries, 1, 'no try used up');
  // Another cause while offline, or the VPN's words with the internet there (Nov 27: a host stall): blamed as before.
  assert.equal(bindsStartFailed(st, 'container cineharbor-sonarr exited (1)', now, true), 'counted');
  mem.set(BINDS_KEY, { phase: 'applying', since: 1, tries: 1 });
  assert.equal(bindsStartFailed(st, 'vpn_connect_failed', now, false), 'counted');
  assert.equal(longBindsWanted(st.get), false);
  // The Mac's internet record: a stretch with no internet open now or ended in the last minutes is "offline near now".
  assert.equal(offlineNear({ stretches: [{ from: now - 30_000, number: true, name: true }] }, now), true);
  assert.equal(offlineNear({ stretches: [{ from: now - 600_000, to: now - 120_000, number: true, name: true }] }, now), true);
  assert.equal(offlineNear({ stretches: [{ from: now - 3_600_000, to: now - 3_000_000, number: true, name: true }] }, now), false);
  assert.equal(offlineNear({ stretches: [{ from: now - 30_000, number: false, name: true }] }, now), false, 'names alone is not "no internet"');
  assert.equal(offlineNear(null, now), false);
});

test("the start's log says the binds were not blamed when the hook finds the Mac had no internet", async () => {
  const settings = { get: () => ({ libraryRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'ch-bindfb-main-')), libraryDisks: [] }) };
  const sm = new StackManager(settings as never, { get: () => ({}) } as never) as never as Record<string, any>;
  sm.setHolds([]);
  sm.retryAfterMs = 10 * 60_000;
  sm.longBindsFailed = async () => 'offline';
  sm.doApply = async () => {
    sm.startLong = true;
    throw new Error('vpn_connect_failed');
  };
  sm.apply();
  await sm.running?.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  const lines = (sm.logLines as string[]).join('\n');
  assert.match(lines, /no internet/);
  assert.doesNotMatch(lines, /the next start writes the short form/);
});
