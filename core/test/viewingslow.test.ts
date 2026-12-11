import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { QbitClient } from '../src/engines/qbittorrent.ts';

/** A tiny qBittorrent that answers the mode read with `answer`, and records what it was sent. */
async function qbitServer(answer: () => string) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${body}`.trim());
      res.end(req.url === '/api/v2/transfer/speedLimitsMode' ? answer() : 'Ok.');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { q: new QbitClient(`http://127.0.0.1:${port}`), seen, close: () => new Promise((r) => server.close(r)) };
}

test('the slow-mode read tells 1 and 0 apart, and any other answer from qBittorrent tells nothing', async () => {
  let answer = '1';
  const s = await qbitServer(() => answer);
  try {
    assert.equal(await s.q.speedLimitsMode(), 1);
    answer = '0';
    assert.equal(await s.q.speedLimitsMode(), 0);
    for (answer of ['', '2', 'Forbidden', '{"mode":1}', 'true']) await assert.rejects(s.q.speedLimitsMode(), /speedLimitsMode/);
  } finally {
    await s.close();
  }
});

test('the slow mode is set, never toggled: the same request twice leaves it the same', async () => {
  const s = await qbitServer(() => '0');
  try {
    await s.q.setSpeedLimitsMode(1);
    await s.q.setSpeedLimitsMode(0);
    assert.deepEqual(s.seen, ['POST /api/v2/transfer/setSpeedLimitsMode mode=1', 'POST /api/v2/transfer/setSpeedLimitsMode mode=0']);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------------------------------
// The slow step, against a fake qBittorrent. The library copy's real cap (system/movecap.ts) runs against
// the same fake for the interleavings.

import { syncSlowMode, slowedLately, type SlowDeps, type SlowRecord } from '../src/system/viewingslow.ts';
import { syncUploadCap, MOVE_UPLOAD_CAP } from '../src/system/movecap.ts';
import type { ViewingSettings } from '../src/settings.ts';

const KiB = 1024;
const CAP = MOVE_UPLOAD_CAP;
const DEFAULTS: ViewingSettings = { enabled: true, up: 512000, down: 2097152 };
const t0 = Date.parse('2026-11-10T19:00:00Z');

/** Only the four calls viewing mode may make, plus the two the copy's cap makes. No torrent call exists here. */
function fakeQbit(init: Partial<{ up_limit: number; dl_limit: number; alt_up_limit: number; alt_dl_limit: number; scheduler_enabled: boolean }> = {}, mode: 0 | 1 = 0) {
  const f = {
    prefs: { up_limit: 0, dl_limit: 0, alt_up_limit: 10 * KiB, alt_dl_limit: 10 * KiB, scheduler_enabled: false, ...init } as Record<string, number | boolean>,
    mode,
    calls: [] as string[],
    /** Calls that throw (qBittorrent not answering). */
    fail: new Set<string>(),
    /** The mode read answers something that is not 0 or 1. */
    odd: false,
    /** A mode switch qBittorrent answers but does not make. */
    ignoreMode: false,
    /** Core "restarts" right after this many more calls: the call is made, then everything after it is lost. */
    cutAfter: Infinity,
    step(name: string) {
      f.calls.push(name);
      if (f.fail.has(name.split(' ')[0])) throw new Error(`${name}: fetch failed`);
    },
    after() {
      if (--f.cutAfter <= 0) {
        f.cutAfter = Infinity;
        throw new Error('restart');
      }
    },
    preferences: async () => {
      f.step('prefs');
      const p = { ...f.prefs };
      f.after();
      return p;
    },
    setPreferences: async (p: Record<string, number>) => {
      f.step(`set ${Object.keys(p).sort().join(',')}`);
      // Only the keys sent are written, kept in whole KiB as qBittorrent does.
      for (const [k, v] of Object.entries(p)) f.prefs[k] = typeof v === 'number' ? Math.floor(v / KiB) * KiB : v;
      f.after();
    },
    speedLimitsMode: async () => {
      f.step('mode?');
      if (f.odd) throw new Error('speedLimitsMode: unexpected answer Forbidden');
      const m = f.mode;
      f.after();
      return m;
    },
    setSpeedLimitsMode: async (m: 0 | 1) => {
      f.step(`mode=${m}`);
      if (!f.ignoreMode) f.mode = m;
      f.after();
    },
    /** What is in force: the slow pair while the slow mode is on, the normal pair otherwise. */
    inForce: () => (f.mode === 1 ? { up: f.prefs.alt_up_limit, dl: f.prefs.alt_dl_limit } : { up: f.prefs.up_limit, dl: f.prefs.dl_limit }),
  };
  return f;
}

function world(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, v)) };
}

/** A small rig: the store, the fake, Settings, the engines' phase, and one round of the slow step. */
function rig(o: { qbit?: ReturnType<typeof fakeQbit>; settings?: Partial<ViewingSettings>; watching?: boolean; uptimeS?: number } = {}) {
  const r = {
    q: o.qbit ?? fakeQbit(),
    st: world(),
    settings: { ...DEFAULTS, ...o.settings } as ViewingSettings,
    engines: { phase: 'ready', enginesUp: true } as { phase: string; enginesUp?: boolean },
    enginesAsked: 0,
    uptimeS: o.uptimeS ?? 3600,
    now: t0,
    logs: [] as string[],
    said: new Set<string>(),
    watch(on: boolean) {
      r.st.set('viewing.state', { on, since: on ? r.now : null });
    },
    deps(): SlowDeps {
      return {
        state: r.st,
        settings: () => r.settings,
        engines: async () => (r.enginesAsked++, r.engines),
        uptimeS: r.uptimeS,
        now: r.now,
        log: (m) => void r.logs.push(m),
        said: r.said,
      };
    },
    round() {
      r.now += 30_000;
      return syncSlowMode(r.q as never, r.deps());
    },
    /** The library copy's own round (the real one), every 2 minutes in Core. */
    copyRound() {
      return syncUploadCap(r.q as never, r.st as never, r.st.get<{ phase: string }>('migrate')?.phase === 'copying', () => {});
    },
    record: () => r.st.get<SlowRecord>('viewing.slow'),
  };
  r.watch(o.watching ?? true);
  return r;
}

test('the record is saved before the first write, and the slow values are written before the slow mode is switched on', async () => {
  const r = rig();
  const seenAtWrite: (SlowRecord | null)[] = [];
  const set = r.q.setPreferences;
  r.q.setPreferences = async (p) => {
    seenAtWrite.push(r.record());
    return set(p);
  };
  assert.equal(await r.round(), 'slowed');
  assert.deepEqual(r.q.calls, ['prefs', 'mode?', 'set alt_dl_limit,alt_up_limit', 'mode=1']);
  assert.deepEqual(seenAtWrite, [{ at: t0 + 30_000, prevUp: 10 * KiB, prevDl: 10 * KiB }]);
  assert.deepEqual(r.q.inForce(), { up: 512000, dl: 2097152 });
  assert.deepEqual(r.record(), { at: t0 + 30_000, prevUp: 10 * KiB, prevDl: 10 * KiB, wroteUp: 512000, wroteDl: 2097152 });
  assert.match(r.logs.join('\n'), /downloads slowed to 2\.0 MB\/s and seeding to 500 KB\/s/);
});

test('viewing never writes up_limit, dl_limit or the scheduler: only its two slow values and the mode', async () => {
  const r = rig({ qbit: fakeQbit({ up_limit: 300 * KiB, dl_limit: 4 * 1048576 }) });
  await r.round();
  r.q.prefs.alt_up_limit = 1; // changed in qBittorrent's own page during the viewing: written again
  r.q.mode = 0;
  await r.round();
  await r.round();
  r.watch(false);
  await r.round();
  await r.round();
  const writes = r.q.calls.filter((c) => c.startsWith('set') || c.startsWith('mode='));
  assert.ok(writes.length >= 5, writes.join());
  for (const w of writes) assert.ok(/^(set alt_dl_limit,alt_up_limit|set alt_up_limit|set alt_dl_limit|mode=[01])$/.test(w), w);
  assert.equal(r.q.prefs.up_limit, 300 * KiB);
  assert.equal(r.q.prefs.dl_limit, 4 * 1048576);
  assert.equal(r.q.prefs.scheduler_enabled, false);
});

test('the copy\'s upload cap still binds while viewing, even with "don\'t slow" or a looser speed', async () => {
  for (const up of [0, 1048576, 2097152]) {
    const r = rig({ settings: { up } });
    r.st.set('migrate', { phase: 'copying' });
    await r.copyRound(); // the copy's cap is on: up_limit = 500 KB/s
    await r.round();
    assert.equal(r.q.mode, 1);
    assert.equal(r.q.inForce().up, CAP, `setting ${up}`);
  }
  // A lower speed than the cap is kept.
  const low = rig({ settings: { up: 256000 } });
  low.st.set('migrate', { phase: 'copying' });
  await low.copyRound();
  await low.round();
  assert.equal(low.q.inForce().up, 256000);
});

test('the copy\'s download cap still binds while viewing, even with "don\'t slow" or a looser download speed', async () => {
  const { MOVE_DOWNLOAD_CAP } = await import('../src/system/movecap.ts');
  for (const down of [0, 8 * 1048576]) {
    const r = rig({ settings: { down } });
    r.st.set('migrate', { phase: 'copying' });
    await r.round();
    assert.equal(r.q.mode, 1);
    assert.equal(r.q.inForce().dl, MOVE_DOWNLOAD_CAP, `setting ${down}`);
  }
  // A lower speed than the cap is kept.
  const low = rig({ settings: { down: 1048576 } });
  low.st.set('migrate', { phase: 'copying' });
  await low.round();
  assert.equal(low.q.inForce().dl, 1048576);
});

test('a copy that starts during a viewing lowers the slow upload at the next round, and the copy saves the owner\'s real limit as its previous value', async () => {
  for (const order of ['viewing first', 'copy first'] as const) {
    const r = rig({ settings: { up: 1048576 } });
    await r.round();
    assert.equal(r.q.inForce().up, 1048576);
    r.st.set('migrate', { phase: 'copying' });
    if (order === 'viewing first') {
      // Viewing reads the copy's phase itself: capped before the copy's own round comes.
      await r.round();
      assert.equal(r.q.inForce().up, CAP, order);
      await r.copyRound();
    } else {
      await r.copyRound();
      await r.round();
    }
    assert.equal(r.q.inForce().up, CAP, order);
    // The copy saw the normal limit (0, the owner's), not viewing's slow value.
    assert.deepEqual(r.st.get('migrate.uploadCap'), { prev: 0 }, order);
    assert.equal(r.q.prefs.up_limit, CAP);
  }
});

test('a viewing that ends during the copy leaves the copy\'s cap in force; a copy that ends during a viewing gets its old limit back after the viewing', async () => {
  // Viewing ends first, then the copy.
  {
    const r = rig({ settings: { up: 2097152 } });
    r.st.set('migrate', { phase: 'copying' });
    await r.copyRound();
    await r.round();
    assert.deepEqual(r.q.inForce(), { up: CAP, dl: 2097152 });
    r.watch(false);
    assert.equal(await r.round(), 'restored');
    assert.deepEqual(r.q.inForce(), { up: CAP, dl: 0 });
    assert.deepEqual(r.st.get('migrate.uploadCap'), { prev: 0 });
    r.st.set('migrate', { phase: 'copied' });
    assert.equal(await r.copyRound(), 'restored');
    assert.deepEqual(r.q.inForce(), { up: 0, dl: 0 });
    assert.deepEqual([r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit], [10 * KiB, 10 * KiB]);
  }
  // The copy ends first, then the viewing.
  {
    const r = rig({ settings: { up: 2097152 } });
    r.st.set('migrate', { phase: 'copying' });
    await r.round();
    await r.copyRound();
    assert.deepEqual(r.q.inForce(), { up: CAP, dl: 2097152 });
    r.st.set('migrate', { phase: 'copied' });
    assert.equal(await r.copyRound(), 'restored');
    // Stored, not in force while the slow mode is on; the next viewing round follows it.
    assert.equal(r.q.prefs.up_limit, 0);
    await r.round();
    assert.deepEqual(r.q.inForce(), { up: 2097152, dl: 2097152 });
    r.watch(false);
    assert.equal(await r.round(), 'restored');
    assert.deepEqual(r.q.inForce(), { up: 0, dl: 0 });
    assert.equal(r.st.get('migrate.uploadCap'), null);
    assert.equal(r.record(), null);
  }
});

test('"don\'t slow" never lifts the owner\'s own limit', async () => {
  const r = rig({ qbit: fakeQbit({ dl_limit: 1048576, up_limit: 100 * KiB }), settings: { down: 0, up: 512000 } });
  await r.round();
  assert.deepEqual(r.q.inForce(), { up: 100 * KiB, dl: 1048576 });
});

test('the record is removed only after qBittorrent reads back the normal mode', async () => {
  const r = rig();
  await r.round();
  r.watch(false);
  r.q.ignoreMode = true;
  assert.equal(await r.round(), 'failed');
  assert.ok(r.record());
  assert.equal(r.q.calls.at(-1), 'mode?');
  r.q.ignoreMode = false;
  assert.equal(await r.round(), 'restored');
  assert.equal(r.record(), null);
  assert.equal(r.q.mode, 0);
});

test('the owner\'s slow values come back after the viewing, and are saved only once (a second viewing does not save viewing\'s own)', async () => {
  const r = rig({ qbit: fakeQbit({ alt_up_limit: 30 * KiB, alt_dl_limit: 70 * KiB }) });
  await r.round();
  await r.round();
  await r.round();
  assert.equal(r.record()!.prevUp, 30 * KiB);
  r.watch(false);
  await r.round();
  assert.deepEqual([r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit, r.q.mode], [30 * KiB, 70 * KiB, 0]);
  // A second viewing, and one whose end was cut by a new viewing before the record went.
  r.watch(true);
  await r.round();
  assert.deepEqual([r.record()!.prevUp, r.record()!.prevDl], [30 * KiB, 70 * KiB]);
  r.watch(false);
  r.q.fail.add('set');
  await r.round(); // mode back to 0, the values not written: the record stays
  r.q.fail.clear();
  r.watch(true);
  await r.round(); // the viewing is back before the record went: same record, same values
  assert.deepEqual([r.record()!.prevUp, r.record()!.prevDl], [30 * KiB, 70 * KiB]);
  assert.equal(r.q.mode, 1);
  r.watch(false);
  await r.round();
  assert.deepEqual([r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit, r.q.mode], [30 * KiB, 70 * KiB, 0]);
});

test('a slow mode switched on by someone else is left alone, during and after the viewing', async () => {
  const r = rig({ qbit: fakeQbit({ alt_up_limit: 50 * KiB, alt_dl_limit: 50 * KiB }, 1) });
  assert.equal(await r.round(), 'standing_aside');
  assert.equal(await r.round(), 'standing_aside');
  r.watch(false);
  assert.equal(await r.round(), 'normal');
  assert.deepEqual(r.q.calls, ['prefs', 'mode?', 'prefs', 'mode?']);
  assert.equal(r.q.mode, 1);
  assert.equal(r.record(), null);
  assert.equal(r.logs.filter((l) => /not CineHarbor's/.test(l)).length, 1);
});

test('the speed scheduler being on leaves the speeds to it; one turned on during a viewing gets the mode back', async () => {
  const r = rig({ qbit: fakeQbit({ scheduler_enabled: true }) });
  assert.equal(await r.round(), 'standing_aside');
  assert.equal(await r.round(), 'standing_aside');
  assert.deepEqual(r.q.calls.filter((c) => !['prefs', 'mode?'].includes(c)), []);
  assert.equal(r.logs.length, 1);
  // Turned on during a viewing: CineHarbor's slow values are put back, the mode is not touched, the record goes.
  const s = rig({ qbit: fakeQbit({ alt_up_limit: 20 * KiB, alt_dl_limit: 40 * KiB }) });
  await s.round();
  s.q.prefs.scheduler_enabled = true;
  s.q.calls.length = 0;
  assert.equal(await s.round(), 'standing_aside');
  assert.deepEqual(s.q.calls, ['prefs', 'mode?', 'set alt_dl_limit,alt_up_limit']);
  assert.deepEqual([s.q.prefs.alt_up_limit, s.q.prefs.alt_dl_limit, s.q.mode], [20 * KiB, 40 * KiB, 1]);
  assert.equal(s.record(), null);
});

test('a forgotten slow mode with viewing\'s own values is taken back by the next viewing and put right at its end', async () => {
  // Left on with CineHarbor's values and no record (a database restored from a backup).
  const r = rig({ qbit: fakeQbit({ alt_up_limit: 512000, alt_dl_limit: 2097152 }, 1) });
  assert.equal(await r.round(), 'slowed');
  assert.deepEqual(r.record(), { at: t0 + 30_000, prevUp: null, prevDl: null, wroteUp: 512000, wroteDl: 2097152 });
  r.watch(false);
  assert.equal(await r.round(), 'restored');
  assert.equal(r.q.mode, 0);
  // The values from before it are not known: they are written back as they were read (so that qBittorrent
  // saves its settings at once), never changed.
  assert.deepEqual(r.q.calls.filter((c) => c.startsWith('set')), ['set alt_dl_limit,alt_up_limit']);
  assert.deepEqual([r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit], [512000, 2097152]);
  assert.equal(r.record(), null);
});

test('qBittorrent not answering keeps the record, and a later round puts the speeds back', async () => {
  const r = rig();
  await r.round();
  r.watch(false);
  r.q.fail.add('mode=0');
  r.q.fail.add('prefs');
  assert.equal(await r.round(), 'failed');
  assert.equal(await r.round(), 'failed');
  assert.ok(r.record());
  assert.equal(r.logs.filter((l) => /could not put qBittorrent's speeds back/.test(l)).length, 1);
  r.q.fail.clear();
  assert.equal(await r.round(), 'restored');
  assert.deepEqual([r.q.mode, r.q.prefs.alt_up_limit, r.record()], [0, 10 * KiB, null]);
});

test('a restart between any two calls ends in the right state', async () => {
  // On the way in (4 calls), then on the way out (3 calls), a restart right after each call in turn.
  for (const phase of ['in', 'out', 'in, then the viewing ends'] as const) {
    for (let k = 1; k <= (phase === 'out' ? 3 : 4); k++) {
      const r = rig({ qbit: fakeQbit({ alt_up_limit: 30 * KiB, alt_dl_limit: 70 * KiB }) });
      if (phase === 'out') {
        await r.round();
        r.watch(false);
      }
      r.q.cutAfter = phase === 'out' ? k + 0 : k;
      if (phase === 'out') r.q.calls.length = 0;
      await r.round(); // cut here: what was in memory is gone
      r.said = new Set();
      if (phase === 'in, then the viewing ends') r.watch(false);
      for (let i = 0; i < 3; i++) await r.round();
      const label = `${phase}, cut after call ${k}`;
      if (phase === 'in') {
        assert.deepEqual([r.q.mode, r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit], [1, 512000, 2097152], label);
        assert.deepEqual([r.record()?.prevUp, r.record()?.prevDl], [30 * KiB, 70 * KiB], label);
        r.watch(false);
        await r.round();
      }
      assert.deepEqual([r.q.mode, r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit, r.record()], [0, 30 * KiB, 70 * KiB, null], label);
    }
  }
});

test('the slow mode is not switched on in a version\'s first 100 seconds, but is switched off then', async () => {
  const r = rig({ uptimeS: 60 });
  assert.equal(await r.round(), 'standing_aside');
  assert.deepEqual(r.q.calls, []);
  assert.equal(r.enginesAsked, 0);
  // Left slow by the version before: put back at once.
  const s = rig({ uptimeS: 3600 });
  await s.round();
  s.uptimeS = 20;
  s.watch(false);
  assert.equal(await s.round(), 'restored');
  assert.equal(s.q.mode, 0);
});

test('with the engines held nothing is asked of qBittorrent, and the speeds are put back once they are up', async () => {
  const r = rig();
  await r.round();
  r.watch(false);
  r.engines = { phase: 'stopped', enginesUp: false };
  r.q.calls.length = 0;
  assert.equal(await r.round(), 'waiting_engines');
  assert.equal(await r.round(), 'waiting_engines');
  assert.deepEqual(r.q.calls, []);
  assert.ok(r.record());
  // Up again after a start that failed with qBittorrent running: like the copy's cap, that is enough.
  r.engines = { phase: 'error', enginesUp: true };
  assert.equal(await r.round(), 'restored');
  assert.equal(r.q.mode, 0);
});

test('with both speeds at "don\'t slow" qBittorrent is never asked anything', async () => {
  const r = rig({ settings: { up: 0, down: 0 } });
  assert.equal(await r.round(), 'normal');
  assert.equal(await r.round(), 'normal');
  assert.deepEqual(r.q.calls, []);
  assert.equal(r.enginesAsked, 0);
  // Nobody watching, nothing left to put back: not asked either.
  const s = rig({ watching: false });
  assert.equal(await s.round(), 'normal');
  assert.deepEqual(s.q.calls, []);
});

test('an answer to the mode read that is not 0 or 1 changes nothing', async () => {
  const r = rig();
  r.q.odd = true;
  assert.equal(await r.round(), 'failed');
  assert.deepEqual(r.q.calls, ['prefs', 'mode?']);
  assert.equal(r.record(), null);
  r.q.odd = false;
  await r.round();
  r.watch(false);
  r.q.odd = true;
  r.q.calls.length = 0;
  assert.equal(await r.round(), 'failed');
  // The mode switch was sent (harmless), but nothing was read as "normal": the record stays.
  assert.ok(r.record());
  assert.deepEqual(r.q.calls, ['prefs', 'mode?']);
});

test('on the way out the normal mode comes first, so the normal speeds are back even when the last write fails', async () => {
  const r = rig();
  await r.round();
  r.watch(false);
  r.q.calls.length = 0;
  r.q.fail.add('set');
  assert.equal(await r.round(), 'failed');
  assert.deepEqual(r.q.calls, ['prefs', 'mode?', 'mode=0', 'mode?', 'set alt_dl_limit,alt_up_limit']);
  assert.deepEqual(r.q.inForce(), { up: 0, dl: 0 });
  assert.ok(r.record());
});

test('a preferences answer without a number for one of the four limits is a failed read: nothing is decided from it', async () => {
  for (const key of ['up_limit', 'dl_limit', 'alt_up_limit', 'alt_dl_limit']) {
    for (const bad of [undefined, 'fast', null, '512000']) {
      // On the way in: no record, nothing written.
      const r = rig();
      if (bad === undefined) delete r.q.prefs[key];
      else r.q.prefs[key] = bad as never;
      assert.equal(await r.round(), 'failed', `${key}=${bad}, on the way in`);
      assert.deepEqual(r.q.calls, ['prefs'], `${key}=${bad}`);
      assert.equal(r.record(), null);
      // During a viewing (a missing up_limit must not read as "no limit" and lift the copy's cap) and on
      // the way out: nothing written, the record stays.
      const s = rig();
      s.st.set('migrate', { phase: 'copying' });
      await s.round();
      for (const watching of [true, false]) {
        s.watch(watching);
        const good = { ...s.q.prefs };
        if (bad === undefined) delete s.q.prefs[key];
        else s.q.prefs[key] = bad as never;
        s.q.calls.length = 0;
        assert.equal(await s.round(), 'failed', `${key}=${bad}, watching ${watching}`);
        assert.deepEqual(s.q.calls, ['prefs'], `${key}=${bad}, watching ${watching}`);
        assert.ok(s.record());
        s.q.prefs = good;
      }
    }
  }
});

/**
 * A stand-in for qBittorrent's WebUI that answers every request after `delay()` ms, for the real client.
 * Time is scaled: every limit the client sets is divided by 100, so "12 s" is 120 ms here.
 */
async function slowWebUi(delay: () => number) {
  const s = { prefs: { up_limit: 0, dl_limit: 0, alt_up_limit: 10 * KiB, alt_dl_limit: 10 * KiB, scheduler_enabled: false } as Record<string, unknown>, mode: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () =>
      setTimeout(() => {
        const url = req.url ?? '';
        if (url.startsWith('/api/v2/app/preferences')) return res.end(JSON.stringify(s.prefs));
        if (url.startsWith('/api/v2/app/setPreferences')) Object.assign(s.prefs, JSON.parse(new URLSearchParams(body).get('json')!));
        else if (url.startsWith('/api/v2/transfer/speedLimitsMode')) return res.end(String(s.mode));
        else if (url.startsWith('/api/v2/transfer/setSpeedLimitsMode')) s.mode = Number(new URLSearchParams(body).get('mode'));
        res.end('Ok.');
      }, delay()),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => realTimeout.call(AbortSignal, ms / 100);
  return {
    s,
    q: new QbitClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    inForceUp: () => Number(s.mode === 1 ? s.prefs.alt_up_limit : s.prefs.up_limit),
    close: () => {
      AbortSignal.timeout = realTimeout;
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

test('a qBittorrent that answers in 12 s still has the copy\'s cap in force during a viewing', async () => {
  let delay = 0;
  const w = await slowWebUi(() => delay);
  try {
    const r = rig({ settings: { up: 0 } });
    r.q = w.q as never;
    assert.equal(await r.round(), 'slowed');
    assert.equal(w.s.mode, 1);
    r.st.set('migrate', { phase: 'copying' });
    delay = 120; // 12 s: within the 30 s qBittorrent's preferences are given, so the copy's own round gets through
    await r.round();
    assert.equal(await r.copyRound(), 'capped');
    await r.round();
    assert.equal(w.inForceUp(), CAP, 'in force (0 = no limit) with the copy recorded as capped');
  } finally {
    await w.close();
  }
});

test('the copy\'s cap holds during a viewing even while qBittorrent never answers the mode read', async () => {
  for (const order of ['copy first', 'viewing first'] as const) {
    for (const up of [0, 1048576, 2097152]) {
      const r = rig({ settings: { up } });
      await r.round();
      r.q.fail.add('mode?');
      r.st.set('migrate', { phase: 'copying' });
      if (order === 'copy first') await r.copyRound();
      assert.equal(await r.round(), 'failed');
      if (order === 'viewing first') await r.copyRound();
      assert.equal(r.q.mode, 1);
      assert.equal(r.q.inForce().up, CAP, `${order}, setting ${up}`);
      // And put back as usual once it answers again.
      r.q.fail.clear();
      r.watch(false);
      r.st.set('migrate', { phase: 'copied' });
      assert.equal(await r.round(), 'restored');
      assert.deepEqual([r.q.mode, r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit], [0, 10 * KiB, 10 * KiB]);
    }
  }
});

test('a slow mode put back is saved by qBittorrent at once, so a hard stop right after leaves normal speeds, also for a slow mode taken back', async () => {
  for (const adopted of [false, true]) {
    const r = rig({ qbit: adopted ? fakeQbit({ alt_up_limit: 512000, alt_dl_limit: 2097152 }, 1) : fakeQbit({ alt_up_limit: 30 * KiB, alt_dl_limit: 70 * KiB }) });
    // Like qBittorrent 5.3: a mode switch is saved to its file 5 s later; setPreferences saves everything at once.
    let file = { mode: r.q.mode, prefs: { ...r.q.prefs } };
    const set = r.q.setPreferences;
    r.q.setPreferences = async (p) => {
      await set(p);
      file = { mode: r.q.mode, prefs: { ...r.q.prefs } };
    };
    assert.equal(await r.round(), 'slowed');
    file = { mode: r.q.mode, prefs: { ...r.q.prefs } }; // the 5 s went by during the viewing
    r.watch(false);
    assert.equal(await r.round(), 'restored');
    // Stopped hard within the 5 s: qBittorrent comes back from its file.
    r.q.mode = file.mode;
    r.q.prefs = { ...file.prefs };
    for (let i = 0; i < 3; i++) await r.round();
    const label = adopted ? 'taken back' : 'normal';
    assert.equal(r.q.mode, 0, label);
    assert.deepEqual([r.q.prefs.alt_up_limit, r.q.prefs.alt_dl_limit], adopted ? [512000, 2097152] : [30 * KiB, 70 * KiB], label);
  }
});

test('downloads count as slowed lately while slowed, while a viewing is on, and for 5 minutes after it ended', () => {
  const at = (init: Record<string, unknown>, now = t0) => slowedLately(world(init), now);
  assert.equal(at({}), false);
  assert.equal(at({ 'viewing.slow': { at: t0, prevUp: 0, prevDl: 0 } }), true);
  assert.equal(at({ 'viewing.state': { on: true, since: t0, endedAt: null } }), true);
  assert.equal(at({ 'viewing.state': { on: false, since: null, endedAt: t0 - 4 * 60_000 } }), true);
  assert.equal(at({ 'viewing.state': { on: false, since: null, endedAt: t0 - 5 * 60_000 } }), false);
  // The clock set back an hour after an end: not slowed lately for ever.
  assert.equal(at({ 'viewing.state': { on: false, since: null, endedAt: t0 + 3600_000 } }), false);
});

test('a slow mode switched on after a failed first try is in the log, and the next viewing\'s failure is said again', async () => {
  const r = rig();
  // The first switch to slow fails; the next round makes it.
  r.q.fail.add('mode=1');
  assert.equal(await r.round(), 'failed');
  r.q.fail.clear();
  assert.equal(await r.round(), 'slowed');
  assert.equal(r.q.mode, 1);
  assert.equal(r.logs.filter((l) => /could not slow qBittorrent/.test(l)).length, 1);
  assert.equal(r.logs.filter((l) => /downloads slowed/.test(l)).length, 1, 'the round that switched it on says so');
  // Later rounds of the same viewing say nothing more.
  await r.round();
  assert.equal(r.logs.filter((l) => /downloads slowed/.test(l)).length, 1);
  r.watch(false);
  assert.equal(await r.round(), 'restored');
  // A second viewing that evening: qBittorrent cannot be read at all. Said again, once.
  r.now += 60 * 60_000;
  r.watch(true);
  r.q.fail.add('prefs');
  const before = r.logs.length;
  assert.equal(await r.round(), 'failed');
  assert.equal(await r.round(), 'failed');
  assert.deepEqual(r.logs.slice(before).filter((l) => /could not slow qBittorrent/.test(l)).length, 1);
});

test('a viewing that ends during the slow-value write does not switch the slow mode on', async () => {
  const r = rig();
  const write = r.q.setPreferences;
  // The detection round saves "nobody" while qBittorrent writes the slow values.
  r.q.setPreferences = async (p: Record<string, number>) => {
    await write(p);
    r.watch(false);
  };
  await r.round();
  assert.equal(r.q.mode, 0);
  assert.ok(!r.q.calls.includes('mode=1'), r.q.calls.join(' '));
  // The record stays, and the next round puts the values back.
  assert.ok(r.record());
  r.q.setPreferences = write;
  assert.equal(await r.round(), 'restored');
});
