import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncPlexQuiet } from '../src/plex/quiet.ts';

test('Plex background media work: off during the move (work stopped), previous settings back after', async () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const prefs: Record<string, string> = { GenerateBIFBehavior: 'asap', GenerateIntroMarkerBehavior: 'scheduled', GenerateCreditsMarkerBehavior: 'never', FriendlyName: 'Mac' };
  const calls: string[] = [];
  const plex = {
    prefs: async () => ({ ...prefs }),
    setPrefs: async (v: Record<string, string>) => {
      Object.assign(prefs, v);
      calls.push(`set ${JSON.stringify(v)}`);
    },
    activities: async () => [
      { uuid: 'u1', type: 'media.generate.bif', title: 'Generating preview thumbnails', cancellable: true },
      { uuid: 'u2', type: 'library.update.section', title: 'Scanning', cancellable: true },
    ],
    cancelActivity: async (u: string) => void calls.push(`cancel ${u}`),
    stopButler: async () => void calls.push('every task'),
    stopButlerTask: async (name: string) => void calls.push(`stop ${name}`),
  };
  assert.equal(await syncPlexQuiet(plex as never, state as never, true, () => {}), 'quieted');
  // The settings first, then the tasks that read the library stopped by name, then the work that can be cancelled.
  assert.equal(calls[0], 'set {"GenerateBIFBehavior":"never","GenerateIntroMarkerBehavior":"never"}');
  assert.equal(calls.at(-1), 'cancel u1');
  const { NIGHT_TASKS } = await import('../src/plex/quiet.ts');
  assert.deepEqual(calls.slice(1, -1).sort(), NIGHT_TASKS.map((t) => `stop ${t}`).sort());
  assert.ok(!calls.includes('every task'), "Plex's scheduled tasks are never all stopped at once: its database backup is not ours to cut off");
  calls.length = 0;
  // Still moving: only the work is stopped again; settings are not re-read over the quiet ones.
  assert.equal(await syncPlexQuiet(plex as never, state as never, true, () => {}), 'stopped_work');
  assert.deepEqual(calls, ['cancel u1']);
  calls.length = 0;
  assert.equal(await syncPlexQuiet(plex as never, state as never, false, () => {}), 'restored');
  assert.deepEqual(prefs, { GenerateBIFBehavior: 'asap', GenerateIntroMarkerBehavior: 'scheduled', GenerateCreditsMarkerBehavior: 'never', FriendlyName: 'Mac' });
  assert.equal(await syncPlexQuiet(plex as never, state as never, false, () => {}), null);
});

/** A Plex whose first settings change is applied but answered too late (`applyFirst`) or not applied at all. */
function slowPlex(prefs: Record<string, string>, applyFirst: boolean) {
  let puts = 0;
  return {
    prefs: async () => ({ ...prefs }),
    setPrefs: async (v: Record<string, string>) => {
      const first = ++puts === 1;
      if (!first || applyFirst) Object.assign(prefs, v);
      if (first) throw new Error('timeout');
    },
    activities: async () => [],
    cancelActivity: async () => {},
    stopButlerTask: async () => {},
  };
}

const memState = () => {
  const mem = new Map<string, unknown>();
  return { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
};

test("after a move the owner's Plex settings come back even when the first quiet request was applied but answered too late", async () => {
  const owner = { GenerateBIFBehavior: 'scheduled', GenerateIntroMarkerBehavior: 'asap', LoudnessAnalysisBehavior: 'scheduled' };
  const prefs: Record<string, string> = { ...owner };
  const plex = slowPlex(prefs, true);
  const state = memState();
  await assert.rejects(() => syncPlexQuiet(plex as never, state as never, true, () => {})); // the tick's error is dropped
  await syncPlexQuiet(plex as never, state as never, true, () => {}); // next round: Plex already says 'never' everywhere
  await syncPlexQuiet(plex as never, state as never, false, () => {}); // the move is over
  assert.deepEqual(prefs, owner);
});

test('a quiet request Plex never got is sent again next round, and the owner settings are never sent during the move', async () => {
  const owner = { GenerateBIFBehavior: 'scheduled', GenerateIntroMarkerBehavior: 'asap' };
  const prefs: Record<string, string> = { ...owner };
  const plex = slowPlex(prefs, false);
  const state = memState();
  await assert.rejects(() => syncPlexQuiet(plex as never, state as never, true, () => {}));
  assert.deepEqual(prefs, owner, 'Plex did not take the first request');
  assert.equal(await syncPlexQuiet(plex as never, state as never, true, () => {}), 'quieted');
  assert.deepEqual(prefs, { GenerateBIFBehavior: 'never', GenerateIntroMarkerBehavior: 'never' });
  assert.equal(await syncPlexQuiet(plex as never, state as never, true, () => {}), null);
  assert.deepEqual(prefs, { GenerateBIFBehavior: 'never', GenerateIntroMarkerBehavior: 'never' });
  assert.equal(await syncPlexQuiet(plex as never, state as never, false, () => {}), 'restored');
  assert.deepEqual(prefs, owner);
});

/**
 * A Plex with the nightly switches, that records what it is asked. `failSetAt`: which settings request
 * (1 = the first) times out; `applyFailed`: Plex made that change all the same; `deaf`: Plex answers every
 * settings request and changes nothing.
 */
function nightPlex(prefs: Record<string, string>, opts: { failFirstSet?: boolean; failSetAt?: number; applyFailed?: boolean; failPrefs?: boolean; deaf?: boolean } = {}) {
  const calls: string[] = [];
  const failAt = opts.failSetAt ?? (opts.failFirstSet ? 1 : 0);
  let sets = 0;
  return {
    calls,
    opts,
    prefs: async () => {
      if (opts.failPrefs) throw new Error('timeout');
      return { ...prefs };
    },
    setPrefs: async (v: Record<string, string>) => {
      const fails = ++sets === failAt;
      if (!opts.deaf && (!fails || opts.applyFailed)) Object.assign(prefs, v);
      calls.push(`set ${JSON.stringify(v)}`);
      if (fails) throw new Error('timeout');
    },
    stopButlerTask: async (name: string) => void calls.push(`stop ${name}`),
  };
}
const at = (hour: number) => new Date(2026, 10, 10, hour, 30);
const nightStore = () => {
  const mem = new Map<string, unknown>();
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v == null ? mem.delete(k) : mem.set(k, v)) };
};

test("during a library copy Plex's nightly analysis is switched off and the task running is stopped; after the move the owner's switches are back", async () => {
  const { syncPlexNight, NIGHT_TASKS } = await import('../src/plex/quiet.ts');
  const owner = { ButlerTaskDeepMediaAnalysis: 'true', ButlerTaskUpgradeMediaAnalysis: 'true', ButlerTaskRefreshLibraries: 'false', ButlerTaskRefreshLocalMedia: 'true', ButlerTaskBackupDatabase: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const prefs: Record<string, string> = { ...owner };
  const plex = nightPlex(prefs);
  const state = nightStore();
  // 03:30, inside Plex's hours: the switches go off and every library-reading task is stopped.
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(3)), 'quieted');
  assert.equal(plex.calls[0], 'set {"ButlerTaskDeepMediaAnalysis":"false","ButlerTaskUpgradeMediaAnalysis":"false","ButlerTaskRefreshLocalMedia":"false"}');
  assert.deepEqual(plex.calls.slice(1).sort(), NIGHT_TASKS.map((t) => `stop ${t}`).sort());
  assert.equal(prefs.ButlerTaskBackupDatabase, 'true', "Plex's own housekeeping is left alone");
  assert.ok(!NIGHT_TASKS.some((t) => /backup|optimi[sz]e|clean/i.test(t)), 'no housekeeping task is ever stopped');
  // Next round, still at night: nothing is read or set again, the tasks are stopped again.
  plex.calls.length = 0;
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(4)), 'stopped');
  assert.ok(plex.calls.every((c) => c.startsWith('stop ')) && plex.calls.length === NIGHT_TASKS.length);
  // By day nothing is asked of Plex at all.
  plex.calls.length = 0;
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(14)), null);
  assert.deepEqual(plex.calls, []);
  // The move is over: exactly the switches that were on are on again.
  assert.equal(await syncPlexNight(plex as never, state as never, false, () => {}, at(14)), 'restored');
  assert.deepEqual(prefs, owner);
  assert.equal(await syncPlexNight(plex as never, state as never, false, () => {}, at(14)), null);
});

test("the nightly switches come back after the move even when Plex applied the first request but answered too late", async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const owner = { ButlerTaskDeepMediaAnalysis: 'true', ButlerTaskUpgradeMediaAnalysis: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const prefs: Record<string, string> = { ...owner };
  const plex = nightPlex(prefs, { failFirstSet: true, applyFailed: true });
  const state = nightStore();
  await assert.rejects(() => syncPlexNight(plex as never, state as never, true, () => {}, at(3)));
  assert.ok(plex.calls.some((c) => c === 'stop DeepMediaAnalysis'), 'the task running now is stopped although the settings request failed');
  // Next round Plex already says "off" everywhere: the saved values are used, not read again.
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(3)), 'quieted');
  await syncPlexNight(plex as never, state as never, false, () => {}, at(9));
  assert.deepEqual(prefs, owner);
});

test('a nightly-switch request that Plex never got is sent again next round', async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const prefs: Record<string, string> = { ButlerTaskDeepMediaAnalysis: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const plex = nightPlex(prefs, { failFirstSet: true });
  const state = nightStore();
  await assert.rejects(() => syncPlexNight(plex as never, state as never, true, () => {}, at(12)));
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'true');
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(12)), 'quieted');
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'false');
});

test('while Plex does not answer, its nightly tasks are still asked to stop, at any hour (its hours are not known yet)', async () => {
  const { syncPlexNight, NIGHT_TASKS } = await import('../src/plex/quiet.ts');
  const plex = nightPlex({}, { failPrefs: true });
  const state = nightStore();
  await assert.rejects(() => syncPlexNight(plex as never, state as never, true, () => {}, at(15)));
  assert.equal(plex.calls.filter((c) => c.startsWith('stop ')).length, NIGHT_TASKS.length);
  assert.equal(state.mem.size, 0, 'nothing is saved before the settings were read');
});

test('a copy that began before this version: the nightly tasks are handled on the next round, and the saved media-work settings are not touched', async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const prefs: Record<string, string> = { ButlerTaskDeepMediaAnalysis: '1', ButlerStartHour: '2', ButlerEndHour: '5' };
  const plex = nightPlex(prefs);
  const state = nightStore();
  const before = { at: 1, prev: { GenerateBIFBehavior: 'asap' } };
  state.set('plex.quiet', before);
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(12)), 'quieted');
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, '0', 'a switch Plex wrote as 1 is switched off as 0');
  assert.deepEqual(state.get('plex.quiet'), before);
  assert.deepEqual((state.get('plex.quietNight') as { prev: unknown; start: number; end: number }).prev, { ButlerTaskDeepMediaAnalysis: '1' });
  await syncPlexNight(plex as never, state as never, false, () => {}, at(12));
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, '1', 'and comes back exactly as it was written');
});

test("Plex's nightly hours: inside them and two hours after, also across midnight; hours that are not known always count", async () => {
  const { inNightHours } = await import('../src/plex/quiet.ts');
  const hours = (start?: number | null, end?: number | null) => Array.from({ length: 24 }, (_, h) => h).filter((h) => inNightHours(h, start, end));
  assert.deepEqual(hours(2, 5), [2, 3, 4, 5, 6]);
  assert.deepEqual(hours(23, 5), [0, 1, 2, 3, 4, 5, 6, 23]);
  assert.deepEqual(hours(22, 23), [0, 22, 23]);
  assert.equal(hours(undefined, 5).length, 24);
  assert.equal(hours(null, null).length, 24);
  assert.equal(hours(3, 3).length, 24);
});

test('the switch back on answered too late, and a new move right after: the nightly tasks go off again, and come back when that move ends', async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const owner = { ButlerTaskDeepMediaAnalysis: 'true', ButlerTaskRefreshLocalMedia: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const prefs: Record<string, string> = { ...owner };
  // The second settings request is the switch back on: Plex makes the change, the answer never arrives.
  const plex = nightPlex(prefs, { failSetAt: 2, applyFailed: true });
  const state = nightStore();
  await syncPlexNight(plex as never, state as never, true, () => {}, at(12));
  await assert.rejects(() => syncPlexNight(plex as never, state as never, false, () => {}, at(12)));
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'true', 'Plex did switch it back on');
  // A new move began before the next round: the record must not be read as "they are off".
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(12)), 'quieted');
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'false');
  assert.equal(prefs.ButlerTaskRefreshLocalMedia, 'false');
  assert.equal(await syncPlexNight(plex as never, state as never, false, () => {}, at(12)), 'restored');
  assert.deepEqual(prefs, owner);
  assert.equal(state.mem.size, 0);
});

test("a Plex that answers but leaves a nightly switch off is asked again every round; the owner's saved switches are kept until it is back on", async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const owner = { ButlerTaskDeepMediaAnalysis: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const prefs: Record<string, string> = { ...owner };
  const plex = nightPlex(prefs);
  const state = nightStore();
  await syncPlexNight(plex as never, state as never, true, () => {}, at(12));
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'false');
  const said: string[] = [];
  plex.opts.deaf = true;
  await assert.rejects(() => syncPlexNight(plex as never, state as never, false, (m) => said.push(m), at(12)), /plex_nightly_tasks_not_back/);
  await assert.rejects(() => syncPlexNight(plex as never, state as never, false, (m) => said.push(m), at(12)), /plex_nightly_tasks_not_back/);
  assert.deepEqual((state.get('plex.quietNight') as { prev: unknown }).prev, { ButlerTaskDeepMediaAnalysis: 'true' }, 'what the owner had is still saved');
  assert.equal(said.filter((m) => /did not switch its nightly tasks back on/.test(m)).length, 1, 'said once, not every round');
  plex.opts.deaf = false;
  assert.equal(await syncPlexNight(plex as never, state as never, false, (m) => said.push(m), at(12)), 'restored');
  assert.equal(prefs.ButlerTaskDeepMediaAnalysis, 'true');
  assert.equal(state.mem.size, 0);
});

test('a Plex that does not take the switch-off is said so in the log, and its nightly tasks are still stopped by name', async () => {
  const { syncPlexNight, NIGHT_TASKS } = await import('../src/plex/quiet.ts');
  const prefs: Record<string, string> = { ButlerTaskDeepMediaAnalysis: 'true', ButlerStartHour: '2', ButlerEndHour: '5' };
  const plex = nightPlex(prefs, { deaf: true });
  const state = nightStore();
  const said: string[] = [];
  assert.equal(await syncPlexNight(plex as never, state as never, true, (m) => said.push(m), at(3)), 'quieted');
  assert.ok(said.some((m) => /did not switch off ButlerTaskDeepMediaAnalysis/.test(m)), said.join(' | '));
  assert.equal(plex.calls.filter((c) => c.startsWith('stop ')).length, NIGHT_TASKS.length);
});

test("only a switch that Plex really writes as on (true or 1) is taken for on: other words are left alone", async () => {
  const { syncPlexNight } = await import('../src/plex/quiet.ts');
  const prefs: Record<string, string> = { ButlerTaskDeepMediaAnalysis: 'constructor', ButlerTaskUpgradeMediaAnalysis: 'toString', ButlerTaskRefreshLibraries: 'false', ButlerTaskRefreshLocalMedia: '', ButlerStartHour: '2', ButlerEndHour: '5' };
  const before = { ...prefs };
  const plex = nightPlex(prefs);
  const state = nightStore();
  assert.equal(await syncPlexNight(plex as never, state as never, true, () => {}, at(12)), 'quieted');
  assert.deepEqual(prefs, before, 'nothing was sent to Plex');
  assert.deepEqual((state.get('plex.quietNight') as { prev: unknown }).prev, {});
});

test("the media-work settings put back too late for the answer, and a new move right after: they are set to never again, and the owner's come back when that move ends", async () => {
  const owner = { GenerateBIFBehavior: 'scheduled', GenerateIntroMarkerBehavior: 'asap' };
  const prefs: Record<string, string> = { ...owner };
  let puts = 0;
  const plex = {
    prefs: async () => ({ ...prefs }),
    // The second settings request is the one that puts the owner's values back: Plex makes the change, the answer never arrives.
    setPrefs: async (v: Record<string, string>) => {
      Object.assign(prefs, v);
      if (++puts === 2) throw new Error('timeout');
    },
    activities: async () => [],
    cancelActivity: async () => {},
    stopButlerTask: async () => {},
  };
  const state = memState();
  await syncPlexQuiet(plex as never, state as never, true, () => {});
  await assert.rejects(() => syncPlexQuiet(plex as never, state as never, false, () => {}));
  assert.deepEqual(prefs, owner, 'Plex did put them back');
  // A new move began before the next round: the record must not be read as "they are off".
  assert.equal(await syncPlexQuiet(plex as never, state as never, true, () => {}), 'quieted');
  assert.deepEqual(prefs, { GenerateBIFBehavior: 'never', GenerateIntroMarkerBehavior: 'never' });
  assert.equal(await syncPlexQuiet(plex as never, state as never, false, () => {}), 'restored');
  assert.deepEqual(prefs, owner);
});
