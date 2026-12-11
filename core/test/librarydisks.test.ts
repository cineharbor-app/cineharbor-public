import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diskOf, diskPrefix } from '../src/system/librarydisks.ts';
import { diskSlug } from '../src/stack/layout.ts';
import { registerLibraryDisks, toHostPath } from '../src/notify/imports.ts';
import { buildCompose } from '../src/stack/compose.ts';

test('which disk an engine path is on', () => {
  assert.equal(diskOf('/data/Movies/Tarn (2026)', ['fast-ssd']), 'main');
  assert.equal(diskOf('/disks/fast-ssd/TV/Succession', ['fast-ssd']), 'fast-ssd');
  assert.equal(diskOf('/disks/other/TV/X', ['fast-ssd']), null);
  assert.equal(diskOf(undefined, []), null);
  assert.equal(diskPrefix('main'), '/data');
  assert.equal(diskPrefix('fast-ssd'), '/disks/fast-ssd');
});

test('disk ids: from the name, unique, never "main"', () => {
  assert.equal(diskSlug('Fast SSD 2'), 'fast-ssd-2');
  assert.equal(diskSlug('Fast SSD 2', ['fast-ssd-2']), 'fast-ssd-2-2');
  assert.equal(diskSlug('Main'), 'main-2');
  assert.equal(diskSlug('???'), 'disk');
});

test('engine paths map back to the Mac on every library disk', () => {
  registerLibraryDisks(() => [{ slug: 'fast-ssd', root: '/Volumes/Fast SSD/CineHarbor' }]);
  assert.equal(toHostPath('/data/Movies/A', '/Volumes/Library/CineHarbor'), '/Volumes/Library/CineHarbor/Movies/A');
  assert.equal(toHostPath('/disks/fast-ssd/TV/B', '/Volumes/Library/CineHarbor'), '/Volumes/Fast SSD/CineHarbor/TV/B');
  assert.equal(toHostPath('/disks/fast-ssdX/TV/B', '/Volumes/Library/CineHarbor'), '/disks/fast-ssdX/TV/B');
  registerLibraryDisks(() => []);
});

test('extra library disks are mounted in Sonarr, Radarr and Bazarr only', () => {
  const c = buildCompose({ libraryRoot: '/Volumes/Library/CineHarbor', libraryDisks: [{ slug: 'fast-ssd', root: '/Volumes/Fast SSD/CineHarbor' }], vpn: null, uid: 501, gid: 20, timezone: 'UTC' }) as { services: Record<string, { volumes?: string[] }> };
  for (const s of ['sonarr', 'radarr', 'bazarr']) assert.ok(c.services[s].volumes!.includes('/Volumes/Fast SSD/CineHarbor:/disks/fast-ssd'), s);
  assert.ok(!c.services.qbittorrent.volumes!.some((v) => v.includes('/disks/')));
});

/** Library disks over fake engines; the library is on a path that counts as mounted on any machine. */
async function disksRig(
  opts: {
    migrate?: Record<string, unknown>;
    quiet?: string;
    moves?: unknown[];
    holdFails?: boolean;
    /** The engines take their time to stop: the hold waits for this. */
    holdGate?: Promise<void>;
    disconnected?: unknown;
    put?: (body: unknown) => Promise<void>;
    freeBytes?: number;
    /** What the engine lists as its commands, and its movies (both read on every call). */
    commands?: () => unknown[];
    movies?: () => unknown[];
    plexRunning?: boolean;
    ejectFails?: boolean;
    /** Whether a folder's disk is connected / a folder is there (default: yes / no). */
    mounted?: (p: string) => boolean;
    exists?: (p: string) => boolean;
    noDiskList?: boolean;
    /** qBittorrent's list (null: no answer). */
    torrents?: () => unknown[] | null;
  } = {},
) {
  const { LibraryDisks } = await import('../src/system/librarydisks.ts');
  const mem = new Map<string, unknown>();
  if (opts.migrate) mem.set('migrate', opts.migrate);
  if (opts.quiet) mem.set('quiet.all', { phase: opts.quiet });
  if (opts.moves) mem.set('disks.moves', opts.moves);
  if (opts.disconnected) mem.set('disks.disconnected', opts.disconnected);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const calls: string[] = [];
  let st = { libraryRoot: '/srv/library/CineHarbor', libraryDisks: [{ slug: 'fast', name: 'Fast', root: '/srv/fast/CineHarbor' }, { slug: 'old', name: 'Old', root: '/srv/old/CineHarbor' }], newItemsDisk: 'main' };
  const settings = { get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) };
  let held: string[] = [];
  const stack = {
    holds: () => [...held],
    hold: async (r: string) => {
      if (!held.includes(r)) held.push(r); // the reason is saved before the engines are stopped
      calls.push(`hold ${r}`);
      await opts.holdGate;
      if (opts.holdFails) throw new Error('compose stop failed');
    },
    release: async (r: string) => {
      held = held.filter((h) => h !== r);
      calls.push(`release ${r}`);
    },
    applyAndWait: async () => void calls.push('apply'),
    engines: () => ({
      radarr: {
        get: async (p: string) => {
          if (p === '/command') return opts.commands?.() ?? [];
          const all = (opts.movies?.() ?? [{ id: 1, title: 'A', path: '/data/Movies/A', sizeOnDisk: 50e9 }]) as { id: number }[];
          const one = /^\/movie\/(\d+)$/.exec(p);
          return one ? all.find((m) => m.id === Number(one[1])) : all;
        },
        delete: async () => {},
        put: async (p: string, body: { path?: string; title?: string }) => {
          // The whole item is sent back with only its folder changed, and the engine is told not to move files.
          const back = /^\/movie\/\d+\?moveFiles=false$/.test(p);
          calls.push(back ? `radarr point back ${body.title}: ${body.path}` : 'radarr move');
          await opts.put?.(body);
        },
      },
      sonarr: { get: async () => [], delete: async () => {} },
      qbit: {
        torrents: async () => {
          const l = opts.torrents?.();
          if (l === null) throw new Error('qBittorrent did not answer');
          return l ?? [];
        },
      },
    }),
  };
  const d = new LibraryDisks(settings as never, stack as never, state as never, () => {}, { ensure: async () => {}, scan: async () => void calls.push('plex scan') });
  // The Mac's side: the disks, Plex and the eject.
  Object.assign(d as unknown as Record<string, unknown>, {
    listDisks: async () => {
      if (opts.noDiskList) throw new Error('diskutil failed');
      return [{ mountPoint: '/srv/fast', availableBytes: opts.freeBytes ?? 1e12 }];
    },
    mounted: opts.mounted ?? (() => true),
    exists: opts.exists ?? (() => false),
    plexRunning: async () => opts.plexRunning ?? true,
    quitPlex: async () => {
      calls.push('quit plex');
      return true;
    },
    startPlex: async () => void calls.push('start plex'),
    eject: async (mount: string) => {
      calls.push(`eject ${mount}`);
      if (opts.ejectFails) throw new Error('disk busy');
    },
  });
  return { d, mem, calls, held: () => [...held] };
}

test('a disk is not disconnected in the middle of a library copy that reads from it, during the switch, or while Stop everything is on', async () => {
  const copy = { phase: 'copying', source: '/srv/library', target: '/srv/new' };
  await assert.rejects(() => disksRig({ migrate: copy }).then((r) => r.d.disconnect('main')), /library_move_running/);
  await assert.rejects(() => disksRig({ migrate: { ...copy, phase: 'copied' } }).then((r) => r.d.disconnect('main')), /library_move_running/);
  await assert.rejects(() => disksRig({ migrate: { ...copy, phase: 'switching' } }).then((r) => r.d.disconnect('fast')), /library_move_running/);
  await assert.rejects(() => disksRig({ quiet: 'waiting' }).then((r) => r.d.disconnect('fast')), /stop_everything_on/);
  // Nothing was held or stopped by a refused request.
  const r = await disksRig({ migrate: copy });
  await r.d.disconnect('main').catch(() => {});
  assert.deepEqual(r.calls, []);
});

test('disconnect: when the engines do not stop, nothing is left held without a way back', async () => {
  const { d, mem, calls } = await disksRig({ holdFails: true });
  await assert.rejects(() => d.disconnect('fast'), /engines_not_stopped/);
  assert.deepEqual(calls, ['hold disk_disconnected:fast', 'release disk_disconnected:fast']);
  assert.equal(mem.get('disks.disconnected'), null);
});

const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

test('"Connected, start everything" pressed while the disconnect is still stopping the engines is refused; the disconnect ends with the engines held and its record together', async () => {
  let open!: () => void;
  const r = await disksRig({ holdGate: new Promise<void>((x) => (open = x)) });
  const going = r.d.disconnect('fast');
  await turns();
  assert.equal((r.mem.get('disks.disconnected') as { stage?: string }).stage, 'stopping', 'shown as on its way, not as "can be unplugged"');
  await assert.rejects(() => r.d.reconnect(), /busy_disconnecting/);
  await assert.rejects(() => r.d.disconnect('old'), /busy_disconnecting|already_disconnected/);
  open();
  await going;
  assert.equal((r.mem.get('disks.disconnected') as { stage?: string }).stage, 'stopped');
  assert.deepEqual(r.held(), ['disk_disconnected:fast']);
  assert.deepEqual(r.calls, ['hold disk_disconnected:fast', 'quit plex', 'eject /srv/fast']);
  // Now it is the owner's turn: everything comes back, and the request does not wait for the engines to start.
  await r.d.reconnect();
  assert.equal(r.mem.get('disks.disconnected'), null);
  assert.deepEqual(r.held(), []);
  assert.deepEqual(r.calls.slice(3), ['start plex', 'release disk_disconnected:fast']);
});

test('a disconnect cut off by a restart is carried on at start: Plex is quit, the disk ejected, and only then is it "can be unplugged"', async () => {
  // Before the restart: the hold was saved and Plex was noted as running; nothing more.
  const r = await disksRig({ disconnected: { slug: 'fast', name: 'Fast', at: 1, stage: 'stopping', plexWasRunning: true }, plexRunning: false });
  await r.d.resume();
  assert.deepEqual(r.calls, ['hold disk_disconnected:fast', 'quit plex', 'eject /srv/fast']);
  assert.deepEqual(r.mem.get('disks.disconnected'), { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped', plexWasRunning: true }, 'Plex is still to be started again, although it is not running now');
  // A finished disconnect is left alone at start.
  const done = await disksRig({ disconnected: { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped', plexWasRunning: true } });
  await done.d.resume();
  assert.deepEqual(done.calls, []);
  // And one from an older version (no stage): it was written only after the eject.
  const old = await disksRig({ disconnected: { slug: 'fast', name: 'Fast', at: 1, plexWasRunning: true } });
  await old.d.resume();
  assert.deepEqual(old.calls, []);
});

test('the Mac does not eject the disk: everything is started again (Plex only if it was running) and nothing says "disconnected"', async () => {
  const r = await disksRig({ ejectFails: true, plexRunning: false });
  await assert.rejects(() => r.d.disconnect('fast'), /eject_failed/);
  assert.deepEqual(r.calls, ['hold disk_disconnected:fast', 'quit plex', 'eject /srv/fast', 'release disk_disconnected:fast']);
  assert.equal(r.mem.get('disks.disconnected'), null);
  assert.equal((r.mem.get('disks.disconnectFailed') as { error: string }).error, 'eject_failed', 'the screen can say why, also when the request itself was cut');
  const withPlex = await disksRig({ ejectFails: true, plexRunning: true });
  await assert.rejects(() => withPlex.d.disconnect('fast'), /eject_failed/);
  assert.ok(withPlex.calls.includes('start plex'));
});

test('a disk that is still connected is never called "can be unplugged" because the list of disks could not be read', async () => {
  const r = await disksRig({ noDiskList: true });
  await assert.rejects(() => r.d.disconnect('fast'), /eject_failed/);
  assert.equal(r.mem.get('disks.disconnected'), null);
  assert.deepEqual(r.held(), []);
});

test('a disconnect that fails because the disk is gone already (it dropped off, or was pulled) leaves it disconnected: Plex is not started on a library with a disk missing', async () => {
  // The disk drops off the bus during the eject itself ("Unable to find disk").
  let there = true;
  const dropped = await disksRig({ ejectFails: true, mounted: () => there });
  (dropped.d as unknown as { eject: (m: string) => Promise<void> }).eject = async (mount) => {
    dropped.calls.push(`eject ${mount}`);
    there = false;
    throw new Error('Unable to find disk');
  };
  await dropped.d.disconnect('fast');
  assert.deepEqual(dropped.calls, ['hold disk_disconnected:fast', 'quit plex', 'eject /srv/fast'], 'nothing started again');
  assert.equal((dropped.mem.get('disks.disconnected') as { stage?: string; plexWasRunning?: boolean }).stage, 'stopped');
  assert.deepEqual(dropped.held(), ['disk_disconnected:fast']);
  // Back again: "Connected, start everything" brings Plex and the engines back.
  there = true;
  await dropped.d.reconnect();
  assert.deepEqual(dropped.calls.slice(3), ['start plex', 'release disk_disconnected:fast']);

  // The engines do not stop (Docker is not up) and the disk is gone: the same end, not "everything keeps running".
  const pulled = await disksRig({ holdFails: true, mounted: () => false });
  await pulled.d.disconnect('fast');
  assert.equal((pulled.mem.get('disks.disconnected') as { stage?: string }).stage, 'stopped');
  assert.deepEqual(pulled.held(), ['disk_disconnected:fast']);
  assert.ok(!pulled.calls.includes('start plex'));
});

test('"Connected, start everything" from an old page, when nothing is disconnected, starts nothing (Plex may be quit on purpose by a switch or Stop everything)', async () => {
  const r = await disksRig();
  await r.d.reconnect();
  assert.deepEqual(r.calls, []);
});

test('at start, engines held for a disconnect that left no record are let go', async () => {
  const r = await disksRig();
  await (r.d as unknown as { stack: { hold: (x: string) => Promise<void> } }).stack.hold('disk_disconnected:fast'); // an older version saved the hold first
  r.calls.length = 0;
  await r.d.resume();
  assert.deepEqual(r.calls, ['release disk_disconnected:fast']);
  assert.deepEqual(r.held(), []);
});

test('a disk is not disconnected while the last switch, or Stop everything, still has Plex to start (it would start on the ejected disk)', async () => {
  const afterSwitch = await disksRig({ migrate: { phase: 'done', engineHold: true, plexStopped: true } });
  await assert.rejects(() => afterSwitch.d.disconnect('fast'), /coming_back/);
  assert.deepEqual(afterSwitch.calls, []);
  const { LibraryDisks: _unused } = await import('../src/system/librarydisks.ts');
  const starting = await disksRig();
  starting.mem.set('quiet.all', { phase: 'starting', plexWasRunning: true });
  await assert.rejects(() => starting.d.disconnect('fast'), /stop_everything_on/);
  starting.mem.set('quiet.all', { phase: 'starting', plexWasRunning: true, plexStarted: true });
  await starting.d.disconnect('fast');
});

test('a disk on a bad cable that makes the Mac\'s eject hang does not leave "Disconnecting…" for ever', async () => {
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const r = await disksRig();
    (r.d as unknown as { eject: () => Promise<void> }).eject = () => new Promise<void>(() => {});
    const going = r.d.disconnect('fast').then(
      () => 'done',
      (e: Error) => e.message,
    );
    await turns();
    mock.timers.tick(151_000);
    assert.equal(await going, 'eject_failed');
    assert.equal(r.mem.get('disks.disconnected'), null);
    assert.deepEqual(r.held(), []);
  } finally {
    mock.timers.reset();
  }
});

test('a disk can be disconnected while "Stop everything" is trying to start everything again (the engines are down then anyway)', async () => {
  const r = await disksRig({ quiet: 'starting' });
  await r.d.disconnect('fast');
  assert.equal((r.mem.get('disks.disconnected') as { stage?: string }).stage, 'stopped');
});

test('a library disk is not removed while items are being moved between any two disks (removing restarts the engines, which do the moving)', async () => {
  const moving = [{ id: 'm1', kind: 'movie', ids: [1], titles: ['A'], to: 'fast', fromFolders: ['/data/Movies/A'], bytes: 1, startedAt: 1 }];
  const { d, calls } = await disksRig({ moves: moving });
  await assert.rejects(() => d.remove('old'), /move_running/);
  assert.deepEqual(calls, []);
});

test('a second disconnect while a disk is already disconnected is refused (it would overwrite what must be undone)', async () => {
  const { d, calls } = await disksRig({ disconnected: { slug: 'old', name: 'Old', at: 1, plexWasRunning: true } });
  await assert.rejects(() => d.disconnect('fast'), /already_disconnected/);
  assert.deepEqual(calls, []);
});

test('items are not moved between disks during a library move, and a move counts what other moves are still bringing to the same disk', async () => {
  const copy = await disksRig({ migrate: { phase: 'copying', source: '/srv/library', target: '/srv/new' } });
  await assert.rejects(() => copy.d.move('movie', [1], 'fast'), /library_move_running/);
  assert.deepEqual(copy.calls, []);
  // 100 GB free; another move is still bringing 60 GB there; this one needs 50 GB.
  const running = [{ id: 'm0', kind: 'tv', ids: [9], titles: ['S'], to: 'fast', fromFolders: ['/data/TV'], bytes: 60e9, startedAt: 1 }];
  const tight = await disksRig({ moves: running, freeBytes: 100e9 });
  await assert.rejects(() => tight.d.move('movie', [1], 'fast'), /not_enough_space/);
  const roomy = await disksRig({ freeBytes: 100e9 });
  await roomy.d.move('movie', [1], 'fast');
  assert.deepEqual(roomy.calls, ['radarr move']);
});

test('a move the engine took but answered too late is still followed; one it refused is not', async () => {
  const late = await disksRig({ put: async () => Promise.reject(new Error('The operation was aborted due to timeout')) });
  const job = await late.d.move('movie', [1], 'fast');
  assert.equal((late.mem.get('disks.moves') as { id: string }[]).some((m) => m.id === job.id), true);
  assert.equal(late.d.movesRunning(), true, 'so that nothing that restarts the engines is allowed meanwhile');
  const refused = await disksRig({ put: async () => Promise.reject(new Error('HTTP 400 Bad Request')) });
  await assert.rejects(() => refused.d.move('movie', [1], 'fast'), /HTTP 400/);
  assert.equal(refused.d.movesRunning(), false);
});

/** Runs `fn` with the clock under the test's control. */
async function withClock(fn: (clock: { now: number }) => Promise<void>) {
  const real = Date.now;
  const clock = { now: real() };
  Date.now = () => clock.now;
  try {
    await fn(clock);
  } finally {
    Date.now = real;
  }
}
const min = 60_000;
const lateAnswer = async () => Promise.reject(new Error('The operation was aborted due to timeout'));

test('a move the engine did not confirm is followed until the engine has shown it and finished it, not ended after one quiet minute', async () => {
  await withClock(async (clock) => {
    let cmds: unknown[] = [];
    const t0 = clock.now;
    const r = await disksRig({ put: lateAnswer, commands: () => cmds, movies: () => [{ id: 1, title: 'A', path: cmds.length ? '/disks/fast/Movies/A' : '/data/Movies/A', sizeOnDisk: 50e9 }] });
    await r.d.move('movie', [1], 'fast');
    // A minute later the engine is still working on the request and has queued nothing yet.
    clock.now = t0 + 61_000;
    await r.d.checkMoves();
    assert.equal(r.d.movesRunning(), true, 'still followed: nothing may restart the engines or eject a disk meanwhile');
    // Then its move command shows up, runs for a while, and ends.
    cmds = [{ name: 'BulkMoveMovie', status: 'started', queued: new Date(t0 + 65_000).toISOString() }];
    clock.now = t0 + 3 * min;
    await r.d.checkMoves();
    assert.equal(r.d.movesRunning(), true);
    cmds = [{ name: 'BulkMoveMovie', status: 'completed', queued: new Date(t0 + 65_000).toISOString() }];
    clock.now = t0 + 9 * min;
    await r.d.checkMoves();
    const job = (r.mem.get('disks.moves') as { finishedAt?: number; error?: string; problem?: string }[])[0];
    assert.ok(job.finishedAt);
    assert.equal(job.error ?? job.problem, undefined);
  });
});

test('a move the engine never took is ended after a quarter of an hour as "did not start", with the items where they were', async () => {
  await withClock(async (clock) => {
    const t0 = clock.now;
    const r = await disksRig({ put: lateAnswer, exists: (p) => p === '/srv/library/CineHarbor/Movies/A' });
    await r.d.move('movie', [1], 'fast');
    clock.now = t0 + 10 * min;
    await r.d.checkMoves();
    assert.equal(r.d.movesRunning(), true, 'the engine may still be on its way to it');
    clock.now = t0 + 16 * min;
    await r.d.checkMoves();
    const job = (r.mem.get('disks.moves') as { finishedAt?: number; problem?: string }[])[0];
    assert.ok(job.finishedAt, 'a job always ends: it must not block a disk switch for ever');
    assert.equal(job.problem, 'not_started');
    assert.ok(!r.calls.some((c) => c.startsWith('radarr point back')), 'nothing to put back: the engine never changed the items');
  });
});

test('a move cut off by an engine restart is not called finished: what did not move is pointed back at its old disk, and the job says so', async () => {
  await withClock(async (clock) => {
    const t0 = clock.now - 60 * min;
    const job = { id: 'm1', kind: 'movie', ids: [1, 2, 3], titles: ['A', 'B', 'C'], to: 'fast', fromFolders: ['/data/Movies'], fromPaths: ['/data/Movies/A', '/data/Movies/B', '/data/Movies/C'], toFolder: '/disks/fast/Movies', bytes: 1, startedAt: t0 };
    // The engine pointed all three at the new disk at once, moved A, was half-way through B, and never got to C.
    const onDisk = new Set(['/srv/fast/CineHarbor/Movies/A', '/srv/library/CineHarbor/Movies/B', '/srv/fast/CineHarbor/Movies/B', '/srv/library/CineHarbor/Movies/C']);
    const r = await disksRig({
      moves: [job],
      commands: () => [{ name: 'BulkMoveMovie', status: 'orphaned', queued: new Date(t0 + 5_000).toISOString() }],
      movies: () => ['A', 'B', 'C'].map((t, i) => ({ id: i + 1, title: t, path: `/disks/fast/Movies/${t}`, sizeOnDisk: 1 })),
      exists: (p) => onDisk.has(p),
    });
    const { registerLibraryDisks } = await import('../src/notify/imports.ts');
    registerLibraryDisks(() => [{ slug: 'fast', root: '/srv/fast/CineHarbor' }]);
    try {
      await r.d.checkMoves();
    } finally {
      registerLibraryDisks(() => []);
    }
    const done = (r.mem.get('disks.moves') as { finishedAt?: number; problem?: string; left?: number; half?: string[] }[])[0];
    assert.ok(done.finishedAt);
    assert.equal(done.problem, 'interrupted');
    assert.equal(done.left, 1, 'C never moved');
    assert.deepEqual(done.half, ['B'], 'B is in both places: for the owner to look at, not touched');
    assert.deepEqual(r.calls.filter((c) => c.startsWith('radarr')), ['radarr point back C: /data/Movies/C'], 'only C, to the very folder its files are in');
  });
});

test('a move whose command ended while nobody was looking (or whose engine restarted after it) is finished cleanly when the items are on the new disk', async () => {
  await withClock(async (clock) => {
    const t0 = clock.now - 60 * min;
    const job = { id: 'm1', kind: 'movie', ids: [1], titles: ['A'], to: 'fast', fromFolders: ['/data/Movies'], fromPaths: ['/data/Movies/A'], toFolder: '/disks/fast/Movies', bytes: 1, startedAt: t0 };
    const r = await disksRig({ moves: [job], commands: () => [], movies: () => [{ id: 1, title: 'A', path: '/disks/fast/Movies/A', sizeOnDisk: 1 }], exists: (p) => p === '/srv/fast/CineHarbor/Movies/A' });
    const { registerLibraryDisks } = await import('../src/notify/imports.ts');
    registerLibraryDisks(() => [{ slug: 'fast', root: '/srv/fast/CineHarbor' }]);
    try {
      // (Two rounds at once — a slow engine makes one outlast its minute — end the job once.)
      await Promise.all([r.d.checkMoves(), r.d.checkMoves()]);
    } finally {
      registerLibraryDisks(() => []);
    }
    const done = (r.mem.get('disks.moves') as { finishedAt?: number; problem?: string; error?: string }[])[0];
    assert.ok(done.finishedAt);
    assert.equal(done.problem ?? done.error, undefined);
    assert.deepEqual(r.calls, ['plex scan']);
  });
});

test('while the old disk of a cut-off move is away, nothing is decided about it', async () => {
  await withClock(async (clock) => {
    const t0 = clock.now - 60 * min;
    const job = { id: 'm1', kind: 'movie', ids: [1], titles: ['A'], to: 'fast', fromFolders: ['/data/Movies'], fromPaths: ['/data/Movies/A'], toFolder: '/disks/fast/Movies', bytes: 1, startedAt: t0 };
    const r = await disksRig({ moves: [job], commands: () => [], movies: () => [{ id: 1, title: 'A', path: '/disks/fast/Movies/A', sizeOnDisk: 1 }], mounted: (p) => !p.startsWith('/srv/library') });
    await r.d.checkMoves();
    assert.equal(r.d.movesRunning(), true);
    assert.deepEqual(r.calls, []);
  });
});

/** A running job over three movies, an hour old, and helpers for the tests below. */
const hourOld = (clock: { now: number }, more: Record<string, unknown> = {}) => ({
  id: 'm1', kind: 'movie', ids: [1, 2, 3], titles: ['A', 'B', 'C'], to: 'fast', fromFolders: ['/data/Movies'],
  fromPaths: ['/data/Movies/A', '/data/Movies/B', '/data/Movies/C'], toFolder: '/disks/fast/Movies', bytes: 1, startedAt: clock.now - 60 * min, ...more,
});
async function withFastDisk(fn: () => Promise<void>) {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  registerLibraryDisks(() => [{ slug: 'fast', root: '/srv/fast/CineHarbor' }]);
  try {
    await fn();
  } finally {
    registerLibraryDisks(() => []);
  }
}
type Ended = { finishedAt?: number; problem?: string; left?: number; half?: string[]; stuck?: string[]; error?: string };

test('a move command that failed half-way: what it never reached is listed on its old disk again, and the engine\'s own words are kept', async () => {
  await withClock(async (clock) => {
    const job = hourOld(clock);
    // A moved; then the command died on B (a folder it may not write to); C was never reached.
    const onDisk = new Set(['/srv/fast/CineHarbor/Movies/A', '/srv/library/CineHarbor/Movies/B', '/srv/library/CineHarbor/Movies/C']);
    const r = await disksRig({
      moves: [job],
      commands: () => [{ name: 'BulkMoveMovie', status: 'failed', message: 'Access to the path is denied', queued: new Date(job.startedAt + 2000).toISOString() }],
      movies: () => ['A', 'B', 'C'].map((t, i) => ({ id: i + 1, title: t, path: `/disks/fast/Movies/${t}`, sizeOnDisk: 1 })),
      exists: (p) => onDisk.has(p),
    });
    await withFastDisk(() => r.d.checkMoves());
    const done = (r.mem.get('disks.moves') as Ended[])[0];
    assert.equal(done.problem, 'interrupted');
    assert.equal(done.left, 2);
    assert.equal(done.error, 'Access to the path is denied');
    assert.deepEqual(r.calls.filter((c) => c.startsWith('radarr')), ['radarr point back B: /data/Movies/B', 'radarr point back C: /data/Movies/C']);
  });
});

test('a later move\'s finished command does not pass for an earlier move that was cut off', async () => {
  await withClock(async (clock) => {
    const first = hourOld(clock, { id: 'a', ids: [1], titles: ['A'], fromPaths: ['/data/Movies/A'] });
    const second = { ...hourOld(clock, { id: 'b', ids: [2], titles: ['B'], fromPaths: ['/data/Movies/B'] }), startedAt: clock.now - 30 * min };
    // The first was cut by an engine restart (no trace of its command); the second ran and completed.
    const onDisk = new Set(['/srv/library/CineHarbor/Movies/A', '/srv/fast/CineHarbor/Movies/B']);
    const r = await disksRig({
      moves: [first, second],
      commands: () => [{ name: 'BulkMoveMovie', status: 'completed', queued: new Date(second.startedAt + 2000).toISOString() }],
      movies: () => ['A', 'B'].map((t, i) => ({ id: i + 1, title: t, path: `/disks/fast/Movies/${t}`, sizeOnDisk: 1 })),
      exists: (p) => onDisk.has(p),
    });
    await withFastDisk(() => r.d.checkMoves());
    const [a, b] = r.mem.get('disks.moves') as Ended[];
    assert.equal(a.problem, 'interrupted', 'A is still on the old disk');
    assert.equal(b.problem, undefined);
  });
});

test('an item the engine itself put back (its files could not be moved) is counted as not moved, although the command completed', async () => {
  await withClock(async (clock) => {
    const job = hourOld(clock, { ids: [1, 2], titles: ['A', 'B'], fromPaths: ['/data/Movies/A', '/data/Movies/B'] });
    const r = await disksRig({
      moves: [job],
      commands: () => [{ name: 'BulkMoveMovie', status: 'completed', queued: new Date(job.startedAt + 2000).toISOString() }],
      // B is listed on its old disk again: the engine could not move its files and said so by itself.
      movies: () => [{ id: 1, title: 'A', path: '/disks/fast/Movies/A', sizeOnDisk: 1 }, { id: 2, title: 'B', path: '/data/Movies/B', sizeOnDisk: 1 }],
      exists: (p) => p === '/srv/fast/CineHarbor/Movies/A' || p === '/srv/library/CineHarbor/Movies/B',
    });
    await withFastDisk(() => r.d.checkMoves());
    const done = (r.mem.get('disks.moves') as Ended[])[0];
    assert.equal(done.problem, 'interrupted');
    assert.equal(done.left, 1);
    assert.ok(!r.calls.some((c) => c.startsWith('radarr point back')), 'nothing to put back');
  });
});

test('items that cannot be listed on their old disk again are named, not called "back on the old disk"; the job still ends', async () => {
  await withClock(async (clock) => {
    const job = hourOld(clock, { ids: [1], titles: ['A'], fromPaths: ['/data/Movies/A'] });
    const r = await disksRig({
      moves: [job],
      commands: () => [],
      movies: () => [{ id: 1, title: 'A', path: '/disks/fast/Movies/A', sizeOnDisk: 1 }],
      exists: (p) => p === '/srv/library/CineHarbor/Movies/A',
      put: async () => Promise.reject(new Error('HTTP 500')),
    });
    await withFastDisk(async () => {
      for (let i = 0; i < 9; i++) await r.d.checkMoves();
      assert.equal(r.d.movesRunning(), true, 'tried again for a while');
      await r.d.checkMoves();
    });
    const done = (r.mem.get('disks.moves') as Ended[])[0];
    assert.ok(done.finishedAt);
    assert.deepEqual(done.stuck, ['A']);
    assert.equal(done.left, 0);
  });
});

// ---------- viewing mode: a move tapped while someone watches waits for the viewing to end ----------

test('a move is put on the list before anything is saved as a job, and a move refused for space is refused at once', async () => {
  const x = await disksRig();
  x.d.viewingHold = () => true;
  await assert.rejects(() => x.d.move('movie', [1], 'fast'), /viewing_now/);
  assert.equal(x.mem.get('disks.moves'), undefined, 'no job saved: it would count as running');
  assert.deepEqual(x.calls, [], 'the engine was not asked');
  // Every other refusal comes first, so a doomed move is not written down for later.
  const tight = await disksRig({ freeBytes: 10e9 });
  tight.d.viewingHold = () => true;
  await assert.rejects(() => tight.d.move('movie', [1], 'fast'), /not_enough_space/);
  const copy = await disksRig({ migrate: { phase: 'copying', source: '/srv/library', target: '/srv/new' } });
  copy.d.viewingHold = () => true;
  await assert.rejects(() => copy.d.move('movie', [1], 'fast'), /library_move_running/);
  const quiet = await disksRig({ quiet: 'stopped' });
  quiet.d.viewingHold = () => true;
  await assert.rejects(() => quiet.d.move('movie', [1], 'fast'), /stop_everything_on/);
  // Started after the viewing ("anyway"): the same move goes through, saved before the engine is asked.
  const job = await x.d.move('movie', [1], 'fast', { anyway: true });
  assert.deepEqual((x.mem.get('disks.moves') as { id: string }[]).map((m) => m.id), [job.id]);
  assert.deepEqual(x.calls, ['radarr move']);
});

test('a waiting move blocks no disconnect, no Stop everything and no switch', async () => {
  const x = await disksRig();
  x.d.viewingHold = () => true;
  await assert.rejects(() => x.d.move('movie', [1], 'fast'), /viewing_now/);
  // What Stop everything, the switch, adding or removing a disk and cleanup ask.
  assert.equal(x.d.movesRunning(), false);
  // A disconnect goes on as if nothing had been tapped.
  await x.d.disconnect('fast');
  assert.ok(x.calls.includes('hold disk_disconnected:fast'), x.calls.join(', '));
});

test('move-all hands nothing to the engines in bulk: Core saves its own queue, and a disk is not removed or disconnected while it runs', async () => {
  const x = await disksRig({ movies: () => [{ id: 1, title: 'A', path: '/data/Movies/A', sizeOnDisk: 5e9 }, { id: 2, title: 'B', path: '/data/Movies/B', sizeOnDisk: 5e9 }] });
  Object.assign(x.d.queue as unknown as Record<string, unknown>, { kick: false, freeBytes: async () => 1e12, volumeId: async () => 'ID' });
  const r = await x.d.startMoveAll('main', 'fast', 'movie');
  assert.equal(r.total, 2);
  assert.deepEqual(x.calls, [], 'nothing was sent to the engine by the tap');
  assert.equal((x.mem.get('disks.moveAll') as { titles: unknown[] }).titles.length, 2);
  assert.equal(x.d.movesRunning(), true);
  await assert.rejects(() => x.d.disconnect('fast'), /move_running/);
  await assert.rejects(() => x.d.startMoveAll('main', 'fast', 'movie'), /move_all_running/);
});

test('a move whose checks straddle a disconnect, Stop everything, a library copy or a disk going away is refused, and nothing is saved or sent', async () => {
  /** A rig whose engine lists its items only once `during` has run: what the owner did meanwhile. */
  const straddle = async (during: (x: Awaited<ReturnType<typeof disksRig>>, gone: Set<string>) => Promise<void> | void, movies?: unknown[]) => {
    const gone = new Set<string>();
    let release!: () => void;
    const holdGate = new Promise<void>((r) => (release = r));
    const x = await disksRig({ holdGate, mounted: (p) => ![...gone].some((g) => p.startsWith(g)), movies: movies && (() => movies) });
    x.d.viewingHold = () => false;
    const items = (x.d as unknown as { items: (k: string) => Promise<unknown[]> }).items.bind(x.d);
    let listed!: () => void;
    const gate = new Promise<void>((r) => (listed = r));
    Object.assign(x.d as unknown as Record<string, unknown>, { items: async (k: string) => (await gate, items(k)) });
    // Started by the list after a film ("anyway"): the viewing check is skipped, every other one is not.
    const moving = x.d.move('movie', [1], 'fast', { anyway: true });
    moving.catch(() => {});
    await during(x, gone);
    listed();
    const err = await moving.then(() => 'moved', (e: Error) => e.message);
    release();
    return { err, saved: x.mem.get('disks.moves') ?? null, sent: x.calls.includes('radarr move') };
  };
  const refused = (err: string) => ({ err, saved: null, sent: false });
  // A disconnect tapped while the engine lists the items: still stopping the engines, then done.
  assert.deepEqual(await straddle((x) => void x.d.disconnect('fast').catch(() => {})), refused('busy_disconnecting'));
  assert.deepEqual(
    await straddle(async (x) => {
      x.mem.set('disks.disconnected', { slug: 'old', name: 'Old', at: 1, stage: 'stopped' });
    }),
    refused('disk_disconnected'),
  );
  assert.deepEqual(await straddle((x) => void x.mem.set('quiet.all', { phase: 'stopping' })), refused('stop_everything_on'));
  assert.deepEqual(await straddle((x) => void x.mem.set('migrate', { phase: 'copying', source: '/srv/library', target: '/srv/new' })), refused('library_move_running'));
  // The target disk, or the disk the items are on, dropped off meanwhile.
  assert.deepEqual(await straddle((_x, gone) => void gone.add('/srv/fast')), refused('disk_not_connected'));
  assert.deepEqual(await straddle((_x, gone) => void gone.add('/srv/old'), [{ id: 1, title: 'A', path: '/disks/old/Movies/A', sizeOnDisk: 50e9 }]), refused('disk_not_connected'));
  // Nothing happened meanwhile: the move goes as before.
  const calm = await straddle(() => {});
  assert.deepEqual([calm.err, (calm.saved as unknown[]).length, calm.sent], ['moved', 1, true]);
});

/** A disk disconnected on purpose and plugged back in, but the Mac mounted it as "<name> 1". */
async function backUnderAnotherName(rename: (there: { now: boolean }) => Promise<{ root: string; name: string }[]>) {
  const there = { now: false };
  const r = await disksRig({ disconnected: { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped', plexWasRunning: true }, mounted: (p) => !p.startsWith('/srv/fast') || there.now });
  await (r.d as unknown as { stack: { hold: (x: string) => Promise<void> } }).stack.hold('disk_disconnected:fast');
  r.calls.length = 0;
  Object.assign(r.d as unknown as Record<string, unknown>, {
    restoreDiskNames: async () => {
      r.calls.push('rename back');
      return rename(there);
    },
  });
  return { ...r, there };
}

test('"Connected, start everything" gives a disk that came back as "<name> 1" its name back, and then starts everything', async () => {
  const r = await backUnderAnotherName(async (there) => ((there.now = true), []));
  await r.d.reconnect();
  assert.deepEqual(r.calls, ['rename back', 'start plex', 'release disk_disconnected:fast']);
  assert.equal(r.mem.get('disks.disconnected'), null);
  // A disk already in its place: no rename is tried.
  const inPlace = await backUnderAnotherName(async () => []);
  inPlace.there.now = true;
  await inPlace.d.reconnect();
  assert.deepEqual(inPlace.calls, ['start plex', 'release disk_disconnected:fast']);
});

test('"Connected, start everything" says the disk is connected under another name when its name cannot be given back, and starts nothing', async () => {
  const r = await backUnderAnotherName(async () => [{ root: '/srv/fast/CineHarbor', name: 'Fast 1' }]);
  await assert.rejects(() => r.d.reconnect(), /^Error: disk_other_name: Fast 1$/);
  assert.deepEqual(r.calls, ['rename back']);
  assert.deepEqual(r.held(), ['disk_disconnected:fast']);
  // Not seen at all: as before.
  const away = await backUnderAnotherName(async () => []);
  await assert.rejects(() => away.d.reconnect(), /^Error: disk_not_connected$/);
});

/**
 * The answer, or a failure after `ms`: a request that is not answered in time fails its test for that reason
 * (this timer keeps the test running meanwhile; the limits under test do not).
 */
function answeredWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

test('"Connected, start everything" does not wait for the rename-back longer than its limit: a rename that never returns still gets its refusal in time', async () => {
  const r = await backUnderAnotherName(() => new Promise(() => {}));
  assert.equal((r.d as unknown as { renameLimit: number }).renameLimit, 12_000);
  (r.d as unknown as { renameLimit: number }).renameLimit = 50;
  const began = Date.now();
  await assert.rejects(() => answeredWithin(r.d.reconnect(), 2000), /disk_not_connected/);
  assert.ok(Date.now() - began < 2000);
  assert.deepEqual(r.held(), ['disk_disconnected:fast']);
});

test('two "Connected, start everything" taps while the rename-back runs start everything once', async () => {
  // One rename for both (the stack runs one at a time), which ends after both taps have asked.
  let done!: () => void;
  let shared: Promise<{ root: string; name: string }[]> | null = null;
  const r = await backUnderAnotherName((there) => (shared ??= new Promise((ok) => (done = () => ((there.now = true), ok([]))))));
  const one = r.d.reconnect();
  const two = r.d.reconnect();
  await turns();
  done();
  await Promise.all([one, two]);
  assert.equal(r.calls.filter((c) => c === 'start plex').length, 1);
  assert.deepEqual(r.held(), []);
});

test('"Connected, start everything": a rename-back that never returns still gets "connected under another name" when a last look sees the disk', { timeout: 10_000 }, async () => {
  const r = await backUnderAnotherName(() => new Promise(() => {}));
  Object.assign(r.d as unknown as Record<string, unknown>, {
    lookForDisks: async () => (r.calls.push('look'), [{ root: '/srv/fast/CineHarbor', name: 'Fast 1' }]),
    renameLimit: 50,
  });
  await assert.rejects(() => answeredWithin(r.d.reconnect(), 2000), /^Error: disk_other_name: Fast 1$/);
  assert.deepEqual(r.calls, ['rename back', 'look']);
  assert.deepEqual(r.held(), ['disk_disconnected:fast']);
});

test('"Connected, start everything" asks for a short wait after each rename (the engines\' start keeps its 10 seconds)', async () => {
  const r = await disksRig({ disconnected: { slug: 'fast', name: 'Fast', at: 1, stage: 'stopped', plexWasRunning: true }, mounted: (p) => !p.startsWith('/srv/fast') });
  const asked: unknown[] = [];
  Object.assign((r.d as unknown as { stack: Record<string, unknown> }).stack, {
    restoreDiskNames: async (...a: unknown[]) => (asked.push(a), []),
    seenUnderOtherName: async () => [],
  });
  await assert.rejects(() => r.d.reconnect(), /^Error: disk_not_connected$/);
  assert.deepEqual(asked, [[3]]);
});

test('"Connected, start everything": a last look that never returns gets "not connected" in time', { timeout: 10_000 }, async () => {
  const r = await backUnderAnotherName(() => new Promise(() => {}));
  assert.equal((r.d as unknown as { lookLimit: number }).lookLimit, 3_000);
  Object.assign(r.d as unknown as Record<string, unknown>, { lookForDisks: () => new Promise(() => {}), renameLimit: 50, lookLimit: 50 });
  const began = Date.now();
  await assert.rejects(() => answeredWithin(r.d.reconnect(), 2000), /^Error: disk_not_connected$/);
  assert.ok(Date.now() - began < 2000);
  assert.deepEqual(r.held(), ['disk_disconnected:fast']);
});

// Nov 23: "Remove from library and eject" left the disk's folders in Plex; the erase of that disk then refused.
function plexWith(sections: { key: string; title: string; type: string; locations: string[] }[], silent = false) {
  const calls: string[] = [];
  return {
    sections,
    calls,
    side: {
      sections: async () => {
        if (silent) throw new Error('timeout');
        return sections.map((s) => ({ ...s, locations: [...s.locations] }));
      },
      setFolders: async (s: { key: string }, l: string[]) => {
        calls.push(`put ${s.key}`);
        sections.find((x) => x.key === s.key)!.locations = [...l];
      },
      refreshSection: async (k: string) => void calls.push(`scan ${k}`),
    },
  };
}

test("removing a library disk takes its folders out of Plex and keeps the others", async () => {
  const r = await disksRig({ movies: () => [] });
  const plex = plexWith([
    { key: '1', title: 'Films', type: 'movie', locations: ['/srv/library/CineHarbor/Movies', '/srv/old/CineHarbor/Movies', '/srv/fast/CineHarbor/Movies'] },
    { key: '2', title: 'Shows', type: 'show', locations: ['/srv/library/CineHarbor/TV', '/srv/old/CineHarbor/TV'] },
  ]);
  (r.d as unknown as { plexFolders: () => unknown }).plexFolders = () => plex.side;
  const out = await r.d.remove('old');
  assert.deepEqual(plex.sections.map((s) => s.locations), [['/srv/library/CineHarbor/Movies', '/srv/fast/CineHarbor/Movies'], ['/srv/library/CineHarbor/TV']]);
  assert.deepEqual(out, { plex: { outcome: 'done', removed: 2, left: 0 } });
  assert.ok(!(r.d as unknown as { extra: () => { slug: string }[] }).extra().some((d) => d.slug === 'old'));
});

test('a Plex that does not answer does not stop the removal of a library disk, and the leftover is said', async () => {
  const r = await disksRig({ movies: () => [] });
  const plex = plexWith([{ key: '1', title: 'Films', type: 'movie', locations: ['/srv/library/CineHarbor/Movies', '/srv/old/CineHarbor/Movies'] }], true);
  (r.d as unknown as { plexFolders: () => unknown }).plexFolders = () => plex.side;
  const out = await r.d.remove('old');
  assert.deepEqual(out, { plex: { outcome: 'plex_no_answer', removed: 0, left: 0 } });
  assert.deepEqual(plex.calls, []);
  assert.ok(!(r.d as unknown as { extra: () => { slug: string }[] }).extra().some((d) => d.slug === 'old'), 'the disk is still removed');
  // Plex not connected in the app: nothing to say about it.
  const r2 = await disksRig({ movies: () => [] });
  assert.deepEqual(await r2.d.remove('old'), { plex: null });
});

// Nov 23: two red lines ("The move to … did not finish. Items not moved: 423") stayed on the card after a cancel had
// brought everything back and the disk they name had left the library. They come from the saved list of the engines'
// move jobs (`disks.moves`); a line is shown only while it is still true.
const DAY = 86_400_000;
const cutJob = (o: Record<string, unknown> = {}) => ({ id: 'j1', kind: 'movie', ids: [1, 2], titles: ['A', 'B'], to: 'fast', fromFolders: ['/data/Movies'], toFolder: '/disks/fast/Movies', bytes: 9e9, startedAt: Date.now() - 2 * DAY, finishedAt: Date.now() - DAY, problem: 'interrupted', left: 423, ...o });
/** The card's own read (`list`), with the Mac's list of disks made up (the rest of the read is the real one). */
async function moveLines(mem: Record<string, unknown>, moves: unknown[]) {
  const r = await disksRig({ moves, movies: () => [] });
  for (const [k, v] of Object.entries(mem)) r.mem.set(k, v);
  Object.assign(r.d as unknown as Record<string, unknown>, { diskList: async () => null });
  const list = await r.d.list();
  return { r, lines: list.moves as { id: string; toName?: string }[] };
}
const ids = (l: { id: string }[]) => l.map((m) => m.id);

test('a move that a cancel has since brought back is no longer said as "did not finish"; while that cancel still runs, it is', async () => {
  const at = Date.now() - 1.5 * DAY;
  // The cancel ended and its card was closed: only its saved "handled up to" time is left.
  assert.deepEqual(ids((await moveLines({ 'disks.moveAll.handledUpTo': at }, [cutJob()])).lines), []);
  // The cancel ended and is still on the card.
  const back = { id: 'b1', mode: 'back', from: 'fast', to: 'main', startedAt: at, since: at, stage: 'done', titles: [], uuids: {}, copiedBytes: 0, copyMs: 0, endedAt: Date.now() - 1000 };
  assert.deepEqual(ids((await moveLines({ 'disks.moveAll.handledUpTo': at, 'disks.moveAll': back }, [cutJob()])).lines), []);
  // Still bringing things back: the move did not finish, and that is still true.
  assert.deepEqual(ids((await moveLines({ 'disks.moveAll.handledUpTo': at, 'disks.moveAll': { ...back, stage: 'moving', endedAt: undefined, paused: true } }, [cutJob()])).lines), ['j1']);
  // A move that began after that cancel is none of its business.
  assert.deepEqual(ids((await moveLines({ 'disks.moveAll.handledUpTo': at }, [cutJob(), cutJob({ id: 'j2', startedAt: Date.now() - 3600_000, finishedAt: Date.now() - 60_000 })])).lines), ['j2']);
});

test('a move line whose disk is no longer a library disk is not shown, and a line that is shown names the disk by its name', async () => {
  const { lines } = await moveLines({}, [cutJob({ id: 'gone', to: 'spare' }), cutJob()]);
  assert.deepEqual(ids(lines), ['j1']);
  assert.equal(lines[0].toName, 'Fast', 'its name, not the lower-case "fast"');
});

test('a move line older than seven days is not shown; a move that ended well is said for a day', async () => {
  const { lines } = await moveLines({}, [
    cutJob({ id: 'old', startedAt: Date.now() - 8 * DAY, finishedAt: Date.now() - 3600_000 }),
    cutJob({ id: 'week', startedAt: Date.now() - 6 * DAY, finishedAt: Date.now() - 5 * DAY }),
    cutJob({ id: 'well-old', problem: undefined, left: undefined, startedAt: Date.now() - 5 * DAY, finishedAt: Date.now() - 4 * DAY }),
    // Nov 26: a "what happened last time" line is shown for a day (web/src/outcomes.ts).
    cutJob({ id: 'well-2d', problem: undefined, left: undefined, startedAt: Date.now() - 3 * DAY, finishedAt: Date.now() - 25 * 3600_000 }),
    cutJob({ id: 'well', problem: undefined, left: undefined, finishedAt: Date.now() - 2 * 3600_000 }),
    cutJob({ id: 'running', problem: undefined, left: undefined, startedAt: Date.now() - 9 * DAY, finishedAt: undefined }),
  ]);
  assert.deepEqual(ids(lines), ['week', 'well', 'running'], 'a move that still runs is always there');
});

test('a move line the owner closed stays closed after a restart and on his other device; a move that still runs cannot be closed', async () => {
  const { r, lines } = await moveLines({}, [cutJob(), cutJob({ id: 'j2' }), cutJob({ id: 'run', finishedAt: undefined, problem: undefined })]);
  assert.deepEqual(ids(lines), ['j1', 'j2', 'run']);
  assert.equal(r.d.closeMove('j1'), true);
  assert.equal(r.d.closeMove('j1'), true, 'a second tap, or his other device, closes nothing more and is no error');
  assert.equal(r.d.closeMove('nobody'), true);
  assert.equal(r.d.closeMove('run'), false);
  assert.deepEqual(ids((await r.d.list()).moves), ['j2', 'run']);
  // A restart of Core: a new one over what was stored.
  const again = await moveLines({}, r.mem.get('disks.moves') as unknown[]);
  assert.deepEqual(ids(again.lines), ['j2', 'run']);
  // The saved job itself is kept (what ran is still known): only its line is closed.
  assert.equal((r.mem.get('disks.moves') as { id: string }[]).length, 3);
  // Closing a line does not hide a move from the cancel's own offer.
  assert.ok((r.mem.get('disks.moves') as { id: string; closedAt?: number }[]).find((m) => m.id === 'j1')?.closedAt);
});

test('a disk that leaves the library takes the lines of its ended moves with it for good: a disk added later under the same name does not bring them back', async () => {
  const saved = (r: { mem: Map<string, unknown> }) => (r.mem.get('disks.moves') as { id: string; closedAt?: number }[]).map((m) => [m.id, typeof m.closedAt]);
  // Removed now: its lines are closed with the removal.
  const a = await disksRig({ moves: [cutJob({ to: 'old' }), cutJob({ id: 'j2' })], movies: () => [] });
  await a.d.remove('old');
  assert.deepEqual(saved(a), [['j1', 'number'], ['j2', 'undefined']]);
  // Removed before this version (the owner's disk): closed at Core's next start.
  const b = await disksRig({ moves: [cutJob({ id: 'gone', to: 'spare' }), cutJob(), cutJob({ id: 'run', to: 'spare', finishedAt: undefined, problem: undefined })], movies: () => [] });
  Object.assign(b.d as unknown as Record<string, unknown>, { diskList: async () => null });
  await b.d.resume();
  assert.deepEqual(saved(b), [['gone', 'number'], ['j1', 'undefined'], ['run', 'undefined']], 'only ended moves have a line to close');
  // A disk added later under that name is another disk: the old line stays closed.
  const settings = (b.d as unknown as { settings: { get: () => { libraryDisks: unknown[] }; update: (p: unknown) => void } }).settings;
  settings.update({ libraryDisks: [...settings.get().libraryDisks, { slug: 'spare', name: 'Spare', root: '/srv/spare/CineHarbor' }] });
  assert.deepEqual(ids((await b.d.list()).moves), ['j1', 'run']);
});

test('a disk whose download list could not be read is not removed', async () => {
  for (const torrents of [() => null, () => [{ hash: 'x', name: 'x', state: 'checkingResumeData', save_path: '/data/.downloads', progress: 1 }]]) {
    const r = await disksRig({ movies: () => [], torrents });
    (r.d as unknown as { settings: { update: (p: object) => void } }).settings.update({ libraryDisks: [{ slug: 'old', name: 'Old', root: '/srv/old/CineHarbor', downloads: 'on', parked: null }] });
    await assert.rejects(() => r.d.remove('old'), /^Error: disk_downloads_unknown$/);
    assert.ok((r.d as unknown as { extra: () => { slug: string }[] }).extra().some((d) => d.slug === 'old'));
  }
  // Not mounted: refused as away.
  const r = await disksRig({ movies: () => [], torrents: () => [] });
  (r.d as unknown as { settings: { update: (p: object) => void } }).settings.update({ libraryDisks: [{ slug: 'old', name: 'Old', root: '/Volumes/Old/CineHarbor', downloads: 'on', parked: null }] });
  await assert.rejects(() => r.d.remove('old'), /disk_away/);
});
