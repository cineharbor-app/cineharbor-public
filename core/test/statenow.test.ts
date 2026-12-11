import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateNow, formatStateNow, type StateNowInput } from '../src/system/statenow.ts';

const now = Date.parse('2026-11-10T12:00:00Z');
const ago = (min: number) => now - min * 60_000;
/** The stored state as a plain object; everything not given is the quiet default. */
const world = (stored: Record<string, unknown> = {}, more: Partial<StateNowInput> = {}): StateNowInput => ({
  now,
  get: <T>(k: string) => (stored[k] as T) ?? null,
  holds: [],
  engines: { phase: 'ready' },
  ...more,
});
const broken = (input: StateNowInput) => stateNow(input).flatMap((l) => (l.broken ?? []).map((b) => `${l.machine}: ${b}`));
const line = (input: StateNowInput, machine: string) => stateNow(input).find((l) => l.machine === machine)!;

test('a library copy that has run for days reads plainly, with nothing broken', () => {
  const w = world({
    migrate: { phase: 'copying', pass: 1, pid: 4242, startedAt: new Date(ago(4 * 24 * 60)).toISOString() },
    'downloads.paused': { at: new Date(ago(3 * 24 * 60)).toISOString(), hashes: ['a', 'b'] },
  });
  assert.equal(line(w, 'Library move').state, 'copying');
  assert.match(line(w, 'Library move').detail!, /run 1; rsync 4242/);
  assert.equal(line(w, 'Downloads').state, 'paused');
  assert.deepEqual(broken(w), []);
});

test('engines held with nobody who owns the hold are called out, whoever left it', () => {
  assert.match(broken(world({}, { holds: ['stop_everything'], engines: { phase: 'idle' } })).join(), /held for "Stop everything", which is idle/);
  assert.match(broken(world({}, { holds: ['library_switch'], engines: { phase: 'idle' } })).join(), /library switch that is neither running nor coming back/);
  assert.match(broken(world({}, { holds: ['disk_disconnected:fast'], engines: { phase: 'idle' } })).join(), /disconnected disk that has no record/);
  // …and the same holds with their owners are fine.
  assert.deepEqual(broken(world({ 'quiet.all': { phase: 'stopped', at: ago(5) } }, { holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
  assert.deepEqual(broken(world({ migrate: { phase: 'switching', step: 'final', engineHold: true } }, { holds: ['library_switch'], engines: { phase: 'idle' } })), []);
  assert.deepEqual(broken(world({ 'disks.disconnected': { slug: 'fast', name: 'Fast', at: ago(3), stage: 'stopped' } }, { holds: ['disk_disconnected:fast'], engines: { phase: 'idle' } })), []);
});

test('a duty that nothing is finishing, a stop that does not end and a job that outlived its work are called out', () => {
  assert.match(broken(world({ migrate: { phase: 'done', engineHold: true, plexStopped: true } }, { holds: ['library_switch'], engines: { phase: 'idle' } })).join(), /still has to bring back: engines, Plex/);
  assert.match(broken(world({ 'quiet.all': { phase: 'stopping', at: ago(45), error: 'docker compose stop timed out' } }, { holds: ['stop_everything'], engines: { phase: 'idle' } })).join(), /stopping for 45 minutes: docker compose stop timed out/);
  assert.match(broken(world({ 'disks.moves': [{ id: 'm', kind: 'movie', ids: [1], to: 'fast', startedAt: ago(26 * 60) }] })).join(), /1 item move\(s\) running for over a day/);
  assert.match(broken(world({ 'disks.disconnected': { slug: 'fast', name: 'Fast', at: ago(3), stage: 'stopped' } })).join(), /recorded as disconnected, and the engines are not held/);
  assert.match(broken(world({ 'plex.pendingScans': [{ folder: '/x', at: new Date(ago(13 * 60)).toISOString() }] })).join(), /waiting for its Plex scan for over 12 hours/);
  assert.match(formatStateNow(stateNow(world({ 'disks.disconnected': { slug: 'fast', name: 'Fast', at: ago(3), stage: 'stopped' } }))), /!! a disk is recorded as disconnected[\s\S]*1 thing\(s\) that should never be true/);
  // A removal waiting to be finished is normal for a day (its round drops it then); older means the round does not run.
  assert.deepEqual(broken(world({ 'cleanup.pending': [{ kind: 'movie', id: 7, dir: '/x', at: ago(20) }] })), []);
  assert.equal(line(world({ 'cleanup.pending': [{ kind: 'movie', id: 7, dir: '/x', at: ago(20) }] }), 'Cleanup').state, '1 removal(s) to finish');
  assert.match(broken(world({ 'cleanup.pending': [{ kind: 'movie', id: 7, dir: '/x', at: ago(26 * 60) }] })).join(), /removal has been waiting to be finished for over a day/);
});

test('GET /api/state answers on an empty install: every machine has its line and nothing is broken', async () => {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/state' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { lines: { machine: string; state: string }[]; broken: number; text: string };
    assert.ok(body.lines.some((l) => l.machine === 'Library move' && l.state === 'idle'));
    assert.ok(body.lines.some((l) => l.machine === 'Stop everything' && l.state === 'idle'));
    assert.equal(body.broken, 0, body.text);
  } finally {
    await app.close();
    db.close();
  }
});

test('the log says when something that should never be true began and when it ended, once each', async () => {
  const { brokenChange } = await import('../src/system/statenow.ts');
  const stuck = (min: number) => stateNow(world({ 'quiet.all': { phase: 'stopping', at: ago(min) } }, { holds: ['stop_everything'], engines: { phase: 'idle' } }));
  const first = brokenChange([], stuck(45));
  assert.match(first.log!, /State check: !! Stop everything: stopping for 45 minutes/);
  // Five minutes later the sentence reads "50 minutes": still the same thing, so nothing is logged again.
  const second = brokenChange(first.now, stuck(50));
  assert.equal(second.log, null);
  const third = brokenChange(second.now, stateNow(world()));
  assert.match(third.log!, /State check: no longer true: Stop everything: stopping for/);
  assert.equal(brokenChange(third.now, stateNow(world())).log, null);
});

test('the Downloads line says who holds a pause, and a resume that is still finishing; one that never ends is called out', () => {
  const at = new Date(ago(60)).toISOString();
  const paused = { 'downloads.paused': { at, hashes: ['a'] } };
  assert.match(line(world({ ...paused, 'quiet.all': { phase: 'waiting', at: ago(50), pausedAt: at } }), 'Downloads').detail!, /held by Stop everything/);
  // The owner paused before the switch began: the switch holds the pause while it runs, and will not end it.
  assert.match(line(world({ ...paused, migrate: { phase: 'switching', step: 'sync' } }), 'Downloads').detail!, /held by the library switch \(paused by the owner before it: stays paused afterwards\)/);
  assert.equal(line(world(paused), 'Downloads').detail, '1 stopped by the pause');
  // After a resume, some downloads were not ready to start yet: normal for a few minutes.
  const resuming = (min: number) => world({ 'downloads.resuming': { hashes: ['a', 'b'], since: new Date(ago(min)).toISOString() } });
  assert.equal(line(resuming(5), 'Downloads').state, 'running');
  assert.match(line(resuming(5), 'Downloads').detail!, /2 still to be started after the resume/);
  assert.deepEqual(broken(resuming(5)), []);
  // A long recheck can keep one waiting for hours; the guard gives up after six: still there later means
  // the guard does not run.
  assert.deepEqual(broken(resuming(45)), []);
  assert.match(broken(resuming(400)).join(), /Downloads: a resume has been finishing for 400 minutes/);
});

test('the copy\'s own protections have their line, and one that outlives the copy is called out', () => {
  const on = { 'migrate.uploadCap': { prev: 0 }, 'migrate.bazarrStopped': true, 'plex.quiet': { at: ago(60), prev: { GenerateBIFBehavior: 'asap' } } };
  // During a copy: all three on, and nothing wrong with that.
  const copying = world({ ...on, migrate: { phase: 'copying', pass: 1, pid: 4242, startedAt: new Date(ago(600)).toISOString() } });
  assert.equal(line(copying, 'Copy protections').state, 'uploads capped, subtitles stopped, Plex background work off');
  assert.deepEqual(broken(copying), []);
  // The copy is over but the switch is still ahead: Plex stays quiet until the move ends; the other two end with the copy.
  const copied = world({ 'plex.quiet': on['plex.quiet'], migrate: { phase: 'copied', copiedAt: new Date(ago(120)).toISOString() } });
  assert.deepEqual(broken(copied), []);
  assert.equal(line(world(), 'Copy protections').state, 'off');
  // Left on long after the copy ended (a Bazarr start that keeps failing, a qBittorrent that never answered).
  const left = world({ ...on, migrate: { phase: 'done', finishedAt: new Date(ago(90)).toISOString() } });
  assert.match(broken(left).join(), /Copy protections: still on 90 minutes after the move ended: uploads capped, subtitles stopped, Plex background work off/);
  // No move at all on record, and something is still on.
  assert.match(broken(world({ 'migrate.bazarrStopped': true })).join(), /Copy protections: on with no library move: subtitles stopped/);
  // Plex's nightly tasks are part of the same hold: fine while the move is on, called out when left off after it.
  const night = { 'plex.quietNight': { at: ago(60), prev: { ButlerTaskDeepMediaAnalysis: 'true' }, start: 2, end: 5 } };
  const moving = world({ ...on, ...night, migrate: { phase: 'copying', pass: 1, pid: 4242, startedAt: new Date(ago(600)).toISOString() } });
  assert.equal(line(moving, 'Copy protections').state, "uploads capped, subtitles stopped, Plex background work off, Plex's nightly tasks off");
  assert.deepEqual(broken(moving), []);
  assert.match(broken(world({ ...night, migrate: { phase: 'done', finishedAt: new Date(ago(90)).toISOString() } })).join(), /Copy protections: still on 90 minutes after the move ended: Plex's nightly tasks off/);
});

test("Plex's quiet switches kept off for a disk rename are not late while the rename runs, and are late again 30 minutes after it ended", () => {
  const quiet = { 'plex.quiet': { at: ago(300), prev: { GenerateBIFBehavior: 'asap' } }, 'plex.quietNight': { at: ago(300), prev: { ButlerTaskDeepMediaAnalysis: 'true' }, start: 2, end: 5 } };
  // A move that ended hours ago, then a rename whose Plex scan has run for four hours: both kept off for the rename.
  const moved = { migrate: { phase: 'done', finishedAt: new Date(ago(600)).toISOString() } };
  const scanning = { phase: 'plex_scan', which: 'main', phaseAt: ago(240), scanFrom: ago(240), scanned: { done: 0, total: 4471, pct: 87, at: ago(1) } };
  const during = world({ ...quiet, ...moved, 'disks.rename': scanning });
  assert.equal(line(during, 'Copy protections').state, "Plex background work off, Plex's nightly tasks off (for the disk rename)");
  assert.deepEqual(broken(during).filter((b) => b.startsWith('Copy protections')), []);
  // With no library move on record at all, too.
  assert.deepEqual(broken(world({ ...quiet, 'disks.rename': scanning })).filter((b) => b.startsWith('Copy protections')), []);
  // A rename that stopped half way (failed) still keeps them off.
  assert.deepEqual(broken(world({ ...quiet, ...moved, 'disks.rename': { ...scanning, phase: 'failed', blockedBy: 'paths_failed' } })).filter((b) => b.startsWith('Copy protections')), []);
  // The rename ended ten minutes ago: the rounds still have their half hour, counted from the rename's end, not the move's.
  const just = world({ ...quiet, ...moved, 'disks.rename': { ...scanning, phase: 'done', endedAt: ago(10) } });
  assert.equal(line(just, 'Copy protections').state, "Plex background work off, Plex's nightly tasks off");
  assert.deepEqual(broken(just).filter((b) => b.startsWith('Copy protections')), []);
  // Ended 45 minutes ago (undone, with no move on record): late by the normal rule.
  const left = world({ ...quiet, 'disks.rename': { ...scanning, phase: 'undone', endedAt: ago(45) } });
  assert.match(broken(left).join(), /Copy protections: still on 45 minutes after the disk rename ended: Plex background work off, Plex's nightly tasks off/);
  // A move that ended after the rename: counted from the move's end.
  const later = world({ ...quiet, migrate: { phase: 'done', finishedAt: new Date(ago(40)).toISOString() }, 'disks.rename': { ...scanning, phase: 'done', endedAt: ago(300) } });
  assert.match(broken(later).join(), /Copy protections: still on 40 minutes after the move ended: Plex background work off, Plex's nightly tasks off/);
  // The rename does not excuse the copy's own cap and subtitles stop.
  assert.match(broken(world({ 'migrate.bazarrStopped': true, ...moved, 'disks.rename': scanning })).join(), /Copy protections: still on 600 minutes after the move ended: subtitles stopped/);
});

test('the copy\'s download cap is on the copy protections\' line with what it holds downloads to, and is called out when left on after the copy', () => {
  const cap = { 'migrate.downloadCap': { prev: 0, at: ago(60) } };
  const copying = world({ ...cap, migrate: { phase: 'copying', pass: 1, pid: 4242, startedAt: new Date(ago(600)).toISOString() } });
  assert.equal(line(copying, 'Copy protections').state, 'downloads capped');
  assert.match(line(copying, 'Copy protections').detail ?? '', /downloads held to 4 MB\/s \(no limit before the copy\)/);
  assert.deepEqual(broken(copying), []);
  // The copy ended; the switch is still ahead: the download cap ends with the copy, like the upload cap.
  const late = world({ ...cap, migrate: { phase: 'copied', copiedAt: new Date(ago(45)).toISOString() } });
  assert.match(broken(late).join(), /Copy protections: still on 45 minutes after the copy ended: downloads capped/);
  assert.match(broken(world(cap)).join(), /Copy protections: on with no library move: downloads capped/);
});

test('the Updates line says when the Mac takes test versions, and stays as it was when it does not', () => {
  assert.equal(line(world({}, { updater: { state: 'idle' } }), 'Updates').state, 'idle');
  assert.equal(line(world({}, { updater: { state: 'idle', channel: 'stable', latest: '0.9.230', available: true } }), 'Updates').state, 'idle (version 0.9.230 waiting)');
  assert.equal(line(world({}, { updater: { state: 'idle', channel: 'beta' } }), 'Updates').state, 'idle, test versions');
  assert.equal(line(world({}, { updater: { state: 'checking', channel: 'beta', latest: '0.9.231', available: true } }), 'Updates').state, 'checking, test versions (version 0.9.231 waiting)');
});

test('a version that failed to start is named on the Updates line, never as waiting, and called out on test versions', () => {
  // The launcher rolled 0.9.231 back after three failed starts: it is still on offer, and never installed again.
  const beta = world({}, { updater: { state: 'idle', channel: 'beta', latest: '0.9.231', available: true, rolledBack: '0.9.231' } });
  assert.equal(line(beta, 'Updates').state, 'idle, test versions (version 0.9.231 failed to start and was rolled back)');
  assert.match(broken(beta).join(), /Updates: test version 0.9.231 failed to start and was rolled back: it must not be sent to everybody/);
  // On a Mac that takes only versions sent to everybody, it is said, but nothing more can be done from there.
  const stable = world({}, { updater: { state: 'idle', channel: 'stable', latest: '0.9.231', available: true, rolledBack: '0.9.231' } });
  assert.equal(line(stable, 'Updates').state, 'idle (version 0.9.231 failed to start and was rolled back)');
  assert.deepEqual(broken(stable), []);
  // A newer version came out since: the old failure is history, said under the line.
  const fixed = world({}, { updater: { state: 'idle', channel: 'beta', latest: '0.9.232', available: true, rolledBack: '0.9.231' } });
  assert.equal(line(fixed, 'Updates').state, 'idle, test versions (version 0.9.232 waiting)');
  assert.match(line(fixed, 'Updates').detail!, /0\.9\.231 failed to start and was rolled back/);
  assert.deepEqual(broken(fixed), []);
});

test('the State now of the running app carries the channel and the rolled-back version', async () => {
  const { readStateNow } = await import('../src/system/statenow.ts');
  const lines = await readStateNow({
    state: { get: () => null },
    stack: { holds: () => [], status: async () => ({ phase: 'ready' }) },
    updater: { status: () => ({ state: 'idle', error: null, latest: '0.9.231', available: true, channel: 'beta', rolledBack: '0.9.231' }) },
    organizer: { status: () => ({ phase: 'idle' }) },
  });
  assert.match(lines.find((l) => l.machine === 'Updates')!.state, /test versions \(version 0\.9\.231 failed to start/);
});

// Viewing mode ----------------------------------------------------------------------------------------

const viewingRec = (o: Record<string, unknown> = {}) => ({ on: false, since: null, seenAt: null, playingAt: null, endedAt: null, unknownSince: null, read: null, frozen: {}, ...o });
const slowRec = { at: ago(60), prevUp: 10240, prevDl: 10240, wroteUp: 512000, wroteDl: 2097152 };

test('the viewing mode line says off, nobody, watching with the speeds, Plex silent, and still slowed — counts only, no names', () => {
  assert.equal(line(world({}, { viewingEnabled: false }), 'Viewing mode').state, 'off (switched off in Settings)');
  assert.equal(line(world(), 'Viewing mode').state, 'nobody watching');
  assert.equal(line(world({ 'viewing.state': viewingRec({ endedAt: ago(30) }) }), 'Viewing mode').detail, `last viewing ${new Date(ago(30)).toISOString()}`);
  const watching = line(world({ 'viewing.state': viewingRec({ on: true, since: ago(40), seenAt: ago(0.5), read: { at: ago(0.5), seen: 'playing', players: 2 } }), 'viewing.slow': slowRec }), 'Viewing mode');
  assert.equal(watching.state, 'watching, 2 player(s)');
  assert.equal(watching.since, new Date(ago(40)).toISOString());
  assert.equal(watching.detail, 'slowed (seeding 500 KB/s, downloads 2.0 MB/s)');
  const silent = line(world({ 'viewing.state': viewingRec({ on: true, since: ago(40), seenAt: ago(5), unknownSince: ago(4.5), read: { at: ago(0.5), seen: 'unknown', players: 0 } }), 'viewing.slow': slowRec }), 'Viewing mode');
  assert.equal(silent.state, 'on, Plex not answering');
  assert.equal(silent.since, new Date(ago(4.5)).toISOString());
  const still = line(world({ 'viewing.state': viewingRec({ endedAt: ago(1) }), 'viewing.slow': slowRec }), 'Viewing mode');
  assert.equal(still.state, 'nobody watching');
  assert.match(still.detail!, /^still slowed/);
  assert.deepEqual(broken(world({ 'viewing.state': viewingRec({ endedAt: ago(1) }), 'viewing.slow': slowRec })), []);
});

test('slow mode still on ten minutes after the last viewing is marked broken, only with the engines up', () => {
  const w = (more: Partial<StateNowInput>) => world({ 'viewing.state': viewingRec({ endedAt: ago(25) }), 'viewing.slow': slowRec }, more);
  assert.match(broken(w({})).join(), /Viewing mode: downloads still slowed 25 minutes after the last viewing/);
  // The engines held or down: the slow step does not run then, by design.
  assert.deepEqual(broken(w({ engines: { phase: 'idle' }, holds: ['stop_everything'], get: w({}).get })).filter((b) => b.startsWith('Viewing')), []);
  assert.deepEqual(broken(w({ engines: { phase: 'starting' } })).filter((b) => b.startsWith('Viewing')), []);
});

test('slow mode left on although viewing mode was switched off is marked broken', () => {
  const w = world({ 'viewing.state': viewingRec({ endedAt: ago(15) }), 'viewing.slow': slowRec }, { viewingEnabled: false });
  assert.deepEqual(broken(w).filter((b) => b.startsWith('Viewing')), ['Viewing mode: slowed although viewing mode is switched off (15 minutes)']);
  assert.deepEqual(broken(world({ 'viewing.state': viewingRec({ endedAt: ago(5) }), 'viewing.slow': slowRec }, { viewingEnabled: false })), []);
});

test('viewing mode on for over twelve hours is marked broken', () => {
  const on = (h: number) => world({ 'viewing.state': viewingRec({ on: true, since: ago(h * 60), seenAt: ago(0.5), read: { at: ago(0.5), seen: 'playing', players: 1 } }) });
  assert.deepEqual(broken(on(11)), []);
  assert.deepEqual(broken(on(13)), ['Viewing mode: on for over 12 hours (a play Plex never closed?)']);
});

test('viewing mode on although Plex has not answered for long is marked broken', () => {
  const on = (min: number) => world({ 'viewing.state': viewingRec({ on: true, since: ago(60), seenAt: ago(min), unknownSince: ago(min - 0.5), read: { at: ago(0.5), seen: 'unknown', players: 0 } }) });
  assert.deepEqual(broken(on(9)), []);
  assert.deepEqual(broken(on(20)), ['Viewing mode: on although Plex has not answered for 20 minutes']);
});

const waitingMove = (atMin: number, id = 'w1') => ({ id, at: ago(atMin), job: 'move', kind: 'movie', ids: [1], to: 'fast' });

test('jobs still waiting long after the viewing, with nothing in the way, are marked broken', () => {
  const ended = viewingRec({ endedAt: ago(25) });
  const w = (more: Record<string, unknown> = {}, input: Partial<StateNowInput> = {}) => world({ 'viewing.state': ended, 'viewing.after': [waitingMove(60), waitingMove(50, 'w2')], ...more }, input);
  assert.deepEqual(broken(w()).filter((b) => b.startsWith('Viewing')), ['Viewing mode: 2 job(s) still waiting 25 minutes after the viewing']);
  assert.match(line(w(), 'Viewing mode').detail!, /2 job\(s\) waiting/);
  // Something is in the way: the runner waits for it, by design.
  for (const [why, more, input] of [
    ['Stop everything', { 'quiet.all': { phase: 'stopped' } }, { holds: ['stop_everything'], engines: { phase: 'idle' } }],
    ['the switch', { migrate: { phase: 'switching', engineHold: true } }, { holds: ['library_switch'], engines: { phase: 'idle' } }],
    ['the way back from the switch', { migrate: { phase: 'done', plexStopped: true } }, {}],
    ['a disconnect', { 'disks.disconnected': { slug: 'fast', name: 'Fast', at: ago(3), stage: 'stopped' } }, { holds: ['disk_disconnected:fast'], engines: { phase: 'idle' } }],
    ['engines not ready', {}, { engines: { phase: 'starting' } }],
  ] as const) {
    assert.deepEqual(broken(w(more, input as Partial<StateNowInput>)).filter((b) => b.startsWith('Viewing')), [], why);
  }
  // A viewing that ended a few minutes ago, or one still on: not yet.
  assert.deepEqual(broken(w({ 'viewing.state': viewingRec({ endedAt: ago(10) }) })).filter((b) => b.startsWith('Viewing')), []);
  assert.deepEqual(broken(w({ 'viewing.state': viewingRec({ on: true, since: ago(60), seenAt: ago(0.5), read: { at: ago(0.5), seen: 'playing', players: 1 } }) })), []);
  // Tapped after the viewing ended (switched off meanwhile, say): counted from the tap.
  assert.deepEqual(broken(world({ 'viewing.state': viewingRec({ endedAt: ago(120) }), 'viewing.after': [waitingMove(5)] })), []);
});

test('a job waiting for over twelve hours is marked broken', () => {
  const on = viewingRec({ on: true, since: ago(14 * 60), seenAt: ago(0.5), read: { at: ago(0.5), seen: 'playing', players: 1 } });
  assert.ok(broken(world({ 'viewing.state': on, 'viewing.after': [waitingMove(13 * 60 + 5)] })).includes('Viewing mode: a job has been waiting for over 12 hours'));
  assert.ok(!broken(world({ 'viewing.state': on, 'viewing.after': [waitingMove(11 * 60)] })).some((b) => /waiting for over 12 hours/.test(b)));
});

test('the viewing mode line says when the weekly backup waits for the viewing', () => {
  const on = viewingRec({ on: true, since: ago(60), seenAt: ago(0.5), read: { at: ago(0.5), seen: 'playing', players: 1 } });
  const lastComplete = (days: number) => new Date(now - days * 24 * 60 * 60_000).toISOString();
  assert.match(line(world({ 'viewing.state': on, 'backup.lastComplete': lastComplete(7.5) }), 'Viewing mode').detail ?? '', /weekly backup waits for the viewing/);
  assert.doesNotMatch(line(world({ 'viewing.state': on, 'backup.lastComplete': lastComplete(3) }), 'Viewing mode').detail ?? '', /backup/, 'not due');
  assert.doesNotMatch(line(world({ 'viewing.state': on, 'backup.lastComplete': lastComplete(8.5) }), 'Viewing mode').detail ?? '', /backup/, 'too late to wait');
  assert.doesNotMatch(line(world({ 'backup.lastComplete': lastComplete(7.5) }), 'Viewing mode').detail ?? '', /backup/, 'nobody watching');
});

test('a long waiting list worked through one job every two minutes raises no alarm in State now; a list that does not move does', async () => {
  const { viewingJobs } = await import('../src/system/viewingjobs.ts');
  const end = now - 20 * 60_000;
  const mem = new Map<string, unknown>([['viewing.state', viewingRec({ endedAt: end })]]);
  const st = { get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
  // Nine moves tapped one by one during the film, on each title's own page.
  st.set('viewing.after', Array.from({ length: 9 }, (_, i) => ({ id: String(i + 1), at: end - 60 * 60_000 + i, job: 'move', kind: 'movie', ids: [i + 1], to: 'fast' })));
  let t = end;
  let started = 0;
  const jobs = viewingJobs({
    state: st,
    settings: { get: () => ({ viewing: { enabled: true, up: 512000, down: 2097152 } }) } as never,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => false,
    starters: { organize: () => {}, move: async () => void started++, cleanup: async () => ({}) },
  });
  // The viewing round ticks every 30 s for twenty minutes after the end; State now is read after each.
  for (t = end + 30_000; t <= end + 20 * 60_000; t += 30_000) {
    await jobs.run(t);
    await jobs.settled();
    const b = stateNow({ now: t, get: (k) => st.get(k), holds: [], engines: { phase: 'ready' }, viewingEnabled: true }).find((l) => l.machine === 'Viewing mode')!.broken;
    assert.deepEqual(b, [], `${(t - end) / 60_000} minutes after the end`);
  }
  assert.equal(started, 9);
  // One job that has not moved for twenty minutes with nothing in the way is still called out.
  assert.deepEqual(broken(world({ 'viewing.state': viewingRec({ endedAt: ago(20) }), 'viewing.after': [waitingMove(60)] })), ['Viewing mode: 1 job(s) still waiting 20 minutes after the viewing']);
});

test('a cleanup the runner holds on purpose behind a move between disks raises no alarm in State now; what else waits is still counted, and the move over, the cleanup is', async () => {
  const { viewingJobs, holdForLater } = await import('../src/system/viewingjobs.ts');
  const mem = new Map<string, unknown>();
  const st = { get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
  // The film ended 40 minutes ago; the move that waited was started then, and the engine is still copying it.
  st.set('viewing.state', viewingRec({ endedAt: ago(40) }));
  st.set('disks.moves', [{ id: '1', kind: 'tv', ids: [3], to: 'fast', startedAt: ago(39), bytes: 1e11 }]);
  holdForLater(st, { job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }, ago(60));
  const jobs = viewingJobs({
    state: st,
    settings: { get: () => ({ viewing: { enabled: true, up: 1, down: 1 } }) } as never,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => now,
    log: () => {},
    movesRunning: () => true,
    starters: { organize: () => {}, move: async () => {}, cleanup: async () => ({}) },
  });
  assert.equal(await jobs.run(now), null, 'the runner waits for the move, by design');
  const viewingBroken = (stored: Record<string, unknown>) => broken(world(stored)).filter((b) => b.startsWith('Viewing'));
  assert.deepEqual(viewingBroken(Object.fromEntries(mem)), [], 'the cleanup waits for the move, by design');
  assert.match(line(world(Object.fromEntries(mem)), 'Viewing mode').detail!, /1 job\(s\) waiting/, 'still said as waiting');
  // An Organize beside it that does not start is still called out, counted alone, from its own tap.
  const withOrganize = { ...Object.fromEntries(mem), 'viewing.after': [...st.get<unknown[]>('viewing.after')!, { id: 'o', at: ago(30), job: 'organize', gen: 1 }] };
  assert.deepEqual(viewingBroken(withOrganize), ['Viewing mode: 1 job(s) still waiting 30 minutes after the viewing']);
  // The move is over: a cleanup that still does not start is called out again.
  const moveOver = { ...Object.fromEntries(mem), 'disks.moves': [{ id: '1', kind: 'tv', ids: [3], to: 'fast', startedAt: ago(39), finishedAt: ago(20), bytes: 1e11 }] };
  assert.deepEqual(viewingBroken(moveOver), ['Viewing mode: 1 job(s) still waiting 40 minutes after the viewing']);
  // The twelve-hour line still covers a cleanup held too long behind a move.
  const old = { ...Object.fromEntries(mem), 'viewing.after': [{ id: 'c', at: ago(13 * 60 + 5), job: 'cleanup', items: [{ kind: 'movie', id: 1 }] }] };
  assert.deepEqual(viewingBroken(old), ['Viewing mode: a job has been waiting for over 12 hours']);
});

test('a move the runner holds on purpose behind a cleanup from the list still working raises no alarm in State now; a cleanup "starting" for over an hour, or an Organize beside it, is called out', async () => {
  const { viewingJobs, holdForLater } = await import('../src/system/viewingjobs.ts');
  const mem = new Map<string, unknown>();
  const st = { get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void mem.set(k, structuredClone(v)) };
  let t = ago(30);
  st.set('viewing.state', viewingRec({ endedAt: ago(30) }));
  holdForLater(st, { job: 'cleanup', items: Array.from({ length: 40 }, (_, i) => ({ kind: 'movie' as const, id: i + 1 })) }, ago(90));
  holdForLater(st, { job: 'move', kind: 'tv', ids: [3], to: 'fast' }, ago(80));
  // The cleanup works through forty titles against slow engines: it is still going.
  let moved = false;
  const jobs = viewingJobs({
    state: st,
    settings: { get: () => ({ viewing: { enabled: true, up: 1, down: 1 } }) } as never,
    engines: async () => ({ phase: 'ready' }),
    uptimeS: () => 3600,
    now: () => t,
    log: () => {},
    movesRunning: () => false,
    starters: { organize: () => {}, move: async () => void (moved = true), cleanup: () => new Promise(() => {}) },
  });
  assert.equal((await jobs.run(t))?.job, 'cleanup');
  for (; t < now; t += 2.5 * 60_000) await jobs.run(t);
  assert.equal(moved, false, 'the move waits for the cleanup, by design');
  const viewingBroken = (stored: Record<string, unknown>, at = now) => broken({ ...world(stored), now: at }).filter((b) => b.startsWith('Viewing'));
  assert.deepEqual(viewingBroken(Object.fromEntries(mem)), [], 'the move waits for the cleanup, by design');
  assert.match(line(world(Object.fromEntries(mem)), 'Viewing mode').detail!, /1 job\(s\) waiting/, 'still said as waiting');
  // An Organize beside it that does not start is still called out, counted alone.
  const withOrganize = { ...Object.fromEntries(mem), 'viewing.after': [...st.get<unknown[]>('viewing.after')!, { id: 'o', at: ago(30), job: 'organize', gen: 1 }] };
  assert.deepEqual(viewingBroken(withOrganize), ['Viewing mode: 1 job(s) still waiting 30 minutes after the viewing']);
  // A cleanup "starting" for over an hour holds the move no more here (a restart cut it, or it is stuck).
  assert.deepEqual(viewingBroken(Object.fromEntries(mem), ago(-35)), ['Viewing mode: 1 job(s) still waiting 65 minutes after the viewing']);
});

test('State now marks a viewing whose round has stopped running, but not in Core\'s first two minutes', () => {
  const on = (readMin: number, more: Partial<StateNowInput> = {}) =>
    world({ 'viewing.state': viewingRec({ on: true, since: ago(60), seenAt: ago(readMin), playingAt: ago(readMin), read: { at: ago(readMin), seen: 'playing', players: 1 } }) }, { uptimeS: 3600, ...more });
  assert.deepEqual(broken(on(8)), ['Viewing mode: the viewing round has not run for 8 minutes']);
  assert.deepEqual(broken(on(4)), [], 'a round every 30 s: five minutes is far');
  // Just after a restart the first round waits 45 s: the record is as old as the time Core was down.
  assert.deepEqual(broken(on(30, { uptimeS: 60 })), []);
  // Not on: no round needs to have read anything.
  assert.deepEqual(broken(world({ 'viewing.state': viewingRec({ endedAt: ago(60), read: { at: ago(60), seen: 'nobody', players: 0 } }) }, { uptimeS: 3600 })), []);
});

test('a slowed record with viewing mode switched off raises no alarm while the engines are held or not up', () => {
  const slowed = { 'viewing.state': viewingRec({ endedAt: ago(30) }), 'viewing.slow': slowRec };
  for (const input of [{ holds: ['stop_everything'], engines: { phase: 'idle' } }, { engines: { phase: 'starting' } }] as Partial<StateNowInput>[]) {
    assert.deepEqual(broken(world(slowed, { viewingEnabled: false, ...input })).filter((b) => b.startsWith('Viewing')), [], JSON.stringify(input));
  }
  assert.deepEqual(broken(world(slowed, { viewingEnabled: false })).filter((b) => b.startsWith('Viewing')), ['Viewing mode: slowed although viewing mode is switched off (30 minutes)']);
});

test('State now says the update waits for a viewing and since when, and a wait for viewings over 12 hours should never be', () => {
  const u = (waitingSince: number) => ({ updater: { state: 'idle', available: true, latest: '9.0.0', waitingFor: 'viewing', waitingSince } });
  const l = line(world({}, u(ago(40))), 'Updates');
  assert.match(l.state, /the install waits for a viewing/);
  assert.equal(l.since, new Date(ago(40)).toISOString());
  assert.deepEqual(broken(world({}, u(ago(40)))), []);
  assert.deepEqual(broken(world({}, u(ago(13 * 60)))), ['Updates: the update has waited for viewings for over 12 hours']);
  const restart = line(world({}, { updater: { state: 'restarting', waitingFor: 'organize_running', waitingSince: ago(5) } }), 'Updates');
  assert.match(restart.state, /the restart waits for organize_running/);
});

test('on a Mac that takes test versions, the Updates line says both the test versions and the wait for a viewing, with both alarms', () => {
  const u = (waitingSince: number, more: Record<string, unknown> = {}) => ({
    updater: { state: 'idle', channel: 'beta', available: true, latest: '0.9.240', waitingFor: 'viewing', waitingSince, ...more },
  });
  const l = line(world({}, u(ago(40))), 'Updates');
  assert.equal(l.state, 'idle, test versions (version 0.9.240 waiting); the install waits for a viewing');
  assert.equal(l.since, new Date(ago(40)).toISOString());
  assert.deepEqual(broken(world({}, u(ago(40)))), []);
  // A test version that was rolled back, and a newer one that has waited for viewings over twelve hours: both said.
  const both = world({}, u(ago(13 * 60), { rolledBack: '0.9.239' }));
  assert.equal(line(both, 'Updates').detail, 'version 0.9.239 failed to start and was rolled back');
  assert.deepEqual(broken(both), ['Updates: the update has waited for viewings for over 12 hours']);
  const failed = world({}, u(ago(13 * 60), { latest: '0.9.239', rolledBack: '0.9.239' }));
  assert.deepEqual(broken(failed), [
    'Updates: test version 0.9.239 failed to start and was rolled back: it must not be sent to everybody',
    'Updates: the update has waited for viewings for over 12 hours',
  ]);
});

test('State now has a line for the one-episode jobs of season packs: how many wait for their torrent, their files, the import, and the packs being let go; a job past its week and two days is marked', () => {
  const DAY = 24 * 60;
  const job = (o: Record<string, unknown>) => ({ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, at: ago(DAY), ...o });
  const jobs = [
    job({ title: 'Show.S01.720p' }), // its torrent not found yet
    job({ hash: 'p' }), // files not chosen yet
    job({ hash: 'p', episodeId: 14, episode: 4, selected: true, whole: false }),
    job({ hash: 'q', title: 'Show.S02.1080p', season: 2, selected: true }),
    job({ hash: 'r', title: 'Other.S01.1080p', selected: true, whole: false, releasing: ago(5) }),
  ];
  const w = world({ 'packs.partial': jobs }, { uptimeS: 3600 });
  const l = line(w, 'Season packs');
  assert.equal(l.state, '5 one-episode job(s)');
  assert.match(l.detail ?? '', /1 waiting for the torrent; 1 for the files; 2 for the import; 1 pack\(s\) being let go/);
  assert.deepEqual(broken(w), []);
  // The week and its one more day are over, two days ago: the round should have ended it.
  const old = world({ 'packs.partial': [...jobs, job({ hash: 's', at: ago(9 * DAY + 10) })] }, { uptimeS: 3600 });
  assert.deepEqual(broken(old), ['Season packs: 1 job(s) older than their week and two days (the week rule should have ended them)']);
  // A release whose extra day began late (the engines held for days) has its two days from then; held engines run no round.
  assert.deepEqual(broken(world({ 'packs.partial': [job({ hash: 's', at: ago(12 * DAY), releaseFailedAt: ago(DAY) })] }, { uptimeS: 3600 })), []);
  assert.deepEqual(broken(world({ 'packs.partial': [job({ hash: 's', at: ago(12 * DAY) })] }, { uptimeS: 3600, holds: ['stop_everything'] })).filter((b) => /Season/.test(b)), []);
  // A job that has waited over two days for its pack's files (its torrent found once, its files never chosen: the
  // torrent may not be there any more) is called out, days before the week rule ends it.
  const waits = world({ 'packs.partial': [job({ hash: 'w', at: ago(4.2 * DAY) }), job({ hash: 'x', at: ago(4.2 * DAY), selected: true })] }, { uptimeS: 3600 });
  assert.deepEqual(broken(waits), ['Season packs: 1 job(s) have waited over two days for their pack\'s files (oldest 4.2 days: its torrent may not be in the download program any more; the week rule ends it)']);
  assert.deepEqual(broken(world({ 'packs.partial': [job({ hash: 'w', at: ago(4.2 * DAY) })] }, { uptimeS: 3600, holds: ['stop_everything'] })).filter((b) => /Season/.test(b)), []);
  // No job, no line.
  assert.ok(!stateNow(world()).some((x) => x.machine === 'Season packs'));
});

test('State now does not mark a season pack job past its week and two days while a younger job of the same pack keeps them all: the jobs of a pack end together', () => {
  const DAY = 24 * 60;
  const job = (o: Record<string, unknown>) => ({ title: 'Show.S01.1080p', seriesId: 1, episodeId: 13, season: 1, episode: 3, hash: 'p', selected: true, ...o });
  const w = world({ 'packs.partial': [job({ at: ago(9 * DAY + 10) }), job({ episodeId: 14, episode: 4, at: ago(2 * DAY) })] }, { uptimeS: 3600 });
  assert.deepEqual(broken(w), []);
  // Of another pack, it is marked all the same.
  const other = world({ 'packs.partial': [job({ at: ago(9 * DAY + 10) }), job({ hash: 'q', title: 'Show.S01.720p', episodeId: 14, episode: 4, at: ago(2 * DAY) })] }, { uptimeS: 3600 });
  assert.deepEqual(broken(other), ['Season packs: 1 job(s) older than their week and two days (the week rule should have ended them)']);
});

test('the VPN line says the provider and whose key is stored, and marks a provider that would start without its own key', () => {
  const vpn = (provider: string | null, otherProvider: string | undefined, hasKey: boolean, keyFor?: string) =>
    world({}, { vpn: { provider, otherProvider, hasKey, keyFor: keyFor ?? null } });
  const nord = vpn('nordvpn', undefined, true, 'nordvpn');
  assert.equal(line(nord, 'VPN').state, 'nordvpn');
  assert.match(line(nord, 'VPN').detail!, /key stored for nordvpn/);
  assert.deepEqual(broken(nord), []);
  assert.deepEqual(broken(vpn('other', 'mullvad', true, 'other:mullvad')), []);
  assert.equal(line(vpn('other', 'mullvad', true, 'other:mullvad'), 'VPN').state, 'other:mullvad');
  // Whose key is not known (an install from before whose values did not agree): said, not marked.
  assert.deepEqual(broken(vpn('other', 'mullvad', true, 'unknown')), []);
  assert.match(line(vpn('other', 'mullvad', true, 'unknown'), 'VPN').detail!, /whose is not known/);
  // No VPN keeps the key of the provider it had: nothing wrong.
  assert.deepEqual(broken(vpn('none', undefined, true, 'other:mullvad')), []);
  assert.deepEqual(broken(vpn(null, undefined, false)), []);
  assert.match(broken(vpn('other', 'mullvad', true, 'other:airvpn')).join(), /VPN: the stored key is for other:airvpn, not for other:mullvad/);
  assert.match(broken(vpn('nordvpn', undefined, true, 'other:airvpn')).join(), /the stored key is for other:airvpn, not for nordvpn/);
  assert.match(broken(vpn('nordvpn', undefined, false, 'nordvpn')).join(), /VPN: nordvpn takes a key, and none is stored/);
  assert.match(broken(vpn('other', 'mullvad', false)).join(), /other:mullvad takes a key, and none is stored/);
});

test('GET /api/state has the VPN line, and an empty install has nothing to mark on it', async () => {
  const { openDb } = await import('../src/db.ts');
  const { buildServer } = await import('../src/server.ts');
  const db = openDb(':memory:');
  const { app } = await buildServer(db, { logger: false });
  try {
    const body = (await app.inject({ method: 'GET', url: '/api/state' })).json() as { lines: { machine: string; state: string; broken?: string[] }[] };
    const vpn = body.lines.find((l) => l.machine === 'VPN');
    assert.equal(vpn?.state, 'not chosen');
    assert.deepEqual(vpn?.broken, []);
  } finally {
    await app.close();
    db.close();
  }
});

test("State now counts a stop's age from when that phase began, not from the press: a stop that waited two days is not \"stopping for days\"", () => {
  const held = { holds: ['stop_everything'], engines: { phase: 'idle' } };
  assert.deepEqual(broken(world({ 'quiet.all': { phase: 'stopping', at: ago(2 * 24 * 60), phaseAt: ago(5) } }, held)), []);
  assert.equal(line(world({ 'quiet.all': { phase: 'stopping', at: ago(2 * 24 * 60), phaseAt: ago(5) } }, held), 'Stop everything').since, new Date(ago(5)).toISOString());
  assert.match(broken(world({ 'quiet.all': { phase: 'stopping', at: ago(2 * 24 * 60), phaseAt: ago(45) } }, held)).join(), /stopping for 45 minutes/);
  assert.deepEqual(broken(world({ 'quiet.all': { phase: 'starting', at: ago(3 * 24 * 60), phaseAt: ago(10) } }, { holds: [], engines: { phase: 'idle' } })), []);
  // A stored stop of an older version (no phaseAt): from the press, as before.
  assert.match(broken(world({ 'quiet.all': { phase: 'stopping', at: ago(45) } }, held)).join(), /stopping for 45 minutes/);
});

test('State now says a short break and its time, and marks one past its time while stopping, stopped or starting, and not one still ahead of it', () => {
  const held = { holds: ['stop_everything'], engines: { phase: 'idle' } };
  const by = ago(-120);
  const s = { phase: 'stopped', at: ago(60), phaseAt: ago(50), short: { shownBy: by, at: ago(60), by, name: 'Made.Up.Owed.S01E01' }, reminded: ['r3'] };
  const l = line(world({ 'quiet.all': s }, held), 'Stop everything');
  assert.equal(l.state, 'stopped (short break)');
  assert.equal(l.since, new Date(ago(50)).toISOString());
  assert.match(l.detail!, new RegExp(`start again by ${new Date(by).toISOString()}; set by Made.Up.Owed.S01E01; reminded: r3`));
  assert.deepEqual(broken(world({ 'quiet.all': s }, held)), []);
  for (const phase of ['stopping', 'stopped', 'starting']) {
    const past = { ...s, phase, phaseAt: ago(5), short: { ...s.short, by: ago(1) } };
    assert.match(broken(world({ 'quiet.all': past }, phase === 'starting' ? { engines: { phase: 'idle' } } : held)).join(), /past the time by which everything had to be started again/, phase);
  }
  // The ordinary stop has no time to be past.
  assert.deepEqual(broken(world({ 'quiet.all': { phase: 'stopped', at: ago(3000), phaseAt: ago(3000) } }, held)), []);
});

test('State now marks what a short break should never be: waiting long with nothing busy, a reminder unsent for half an hour, left on an idle stop, stopped with no time saved', () => {
  const held = { holds: ['stop_everything'], engines: { phase: 'idle' } };
  const waiting = (min: number) => ({ 'quiet.all': { phase: 'waiting', at: ago(min), phaseAt: ago(min), pausedAt: 'x', short: { shownBy: ago(-600), at: ago(min) } } });
  assert.deepEqual(broken(world(waiting(10))), []);
  assert.match(broken(world(waiting(16))).join(), /a short break has waited 16 minutes with nothing busy/);
  // A move that began meanwhile holds it on purpose (it turns back before its time).
  assert.deepEqual(broken(world({ ...waiting(16), 'disks.moves': [{ id: 'm', kind: 'tv', ids: [1], to: 'x', startedAt: ago(10) }] })), []);
  const stopped = { phase: 'stopped', at: ago(300), phaseAt: ago(290), short: { shownBy: ago(-60), at: ago(300), by: ago(-60) } };
  assert.match(broken(world({ 'quiet.all': { ...stopped, remindDueSince: ago(31) } }, held)).join(), /a reminder due for 31 minutes could not be sent/);
  assert.deepEqual(broken(world({ 'quiet.all': { ...stopped, remindDueSince: ago(20) } }, held)), []);
  assert.match(broken(world({ 'quiet.all': { phase: 'idle', short: { shownBy: 1, at: 1 } } })).join(), /a short break left on an idle stop/);
  assert.match(broken(world({ 'quiet.all': { ...stopped, short: { shownBy: 1, at: 1 } } }, held)).join(), /a short break stopped with no time saved/);
  assert.deepEqual(broken(world({ 'quiet.all': { ...stopped, short: { shownBy: 1, at: 1, by: null } } }, held)), [], 'nothing was owed: no time to keep');
  // A short break that did not begin is said while its reason is kept.
  assert.match(line(world({ 'quiet.all': { phase: 'idle', turnedBack: { code: 'time_changed', at: ago(5) } } }), 'Stop everything').detail!, /turned back: time_changed/);
  assert.equal(line(world({ 'quiet.all': { phase: 'idle', turnedBack: { code: 'time_changed', at: ago(45) } } }), 'Stop everything').detail, undefined);
});

test('State now marks an ordinary stop held for more than six hours by a file check that does not end, and says which torrent it waits for', () => {
  const waiting = (min: number, more: Record<string, unknown> = {}) => ({ 'quiet.all': { phase: 'waiting', at: ago(min + 5), phaseAt: ago(min + 5), pausedAt: 'x', settlingSince: ago(min), settlingName: 'Made.Up.Recheck.S01E06', ...more } });
  assert.deepEqual(broken(world(waiting(5 * 60))), []);
  assert.match(line(world(waiting(5 * 60)), 'Stop everything').detail!, /waits for a file check of Made\.Up\.Recheck\.S01E06/);
  assert.deepEqual(broken(world(waiting(6 * 60 + 1))), ['Stop everything: waits for a file check that does not end: Made.Up.Recheck.S01E06']);
  // A short break has its own limit (ten minutes): this mark is the ordinary wait's.
  assert.deepEqual(broken(world(waiting(6 * 60 + 1, { short: { shownBy: ago(-600), at: ago(3) } }))), []);
});

test('State now says when an ordinary stop waits on a torrent list that tells nothing, and since when', () => {
  const at = ago(4);
  const d = line(world({ 'quiet.all': { phase: 'waiting', at, phaseAt: at, pausedAt: 'x', emptySince: ago(3) } }), 'Stop everything').detail!;
  assert.match(d, new RegExp(`waits: the torrent list tells nothing since ${new Date(ago(3)).toISOString().slice(11, 16)}`));
});
test('the translations asked from here are counted by their place in CineHarbor’s line, with the oldest waiting since when; two with the engine at once, or one past its limit, are called out', () => {
  assert.equal(line(world(), 'Translations').state, 'none');
  const entry = (o: Record<string, unknown>) => ({ kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(5), phaseAt: ago(5), ...o });
  const w = world({
    'subtitles.translations': {
      'movie:1': entry({ phase: 'started', seen: 'running' }),
      'movie:2': entry({ phase: 'queued', askedAt: ago(4), phaseAt: ago(4) }),
      'movie:3': entry({ phase: 'queued', askedAt: ago(40), phaseAt: ago(40), waitFrom: ago(20) }),
      'movie:4': entry({ phase: 'failed', reason: 'source_unreadable', endedAt: ago(60) }),
      'movie:5': entry({ phase: 'done', endedAt: ago(30) }),
      'movie:6': entry({ phase: 'failed', reason: 'bazarr_busy', endedAt: ago(26 * 60) }),
    },
  });
  const tr = line(w, 'Translations');
  assert.equal(tr.state, '2 queued, 1 started, 1 failed in the last day');
  assert.match(tr.detail ?? '', /the oldest waiting in the line since /);
  assert.match(tr.detail ?? '', /1 done in the last day/);
  assert.deepEqual(broken(w), []);
  // The line gives the engine one translation at a time: two with it at once should never be.
  const two = world({ 'subtitles.translations': { 'movie:1': entry({ phase: 'started' }), 'movie:2': entry({ phase: 'sending' }) } });
  assert.match(broken(two).join(), /Translations: 2 translations are with the subtitle engine at once/);
  // Past its limit with nothing ending it: a queued one over twelve hours (time while stopped not counted), a stuck extraction.
  const late = world({ 'subtitles.translations': { 'movie:1': entry({ phase: 'queued', askedAt: ago(13 * 60), phaseAt: ago(13 * 60) }), 'movie:2': entry({ phase: 'extracting', phaseAt: ago(16) }) } });
  assert.match(broken(late).join(), /movie:1 has waited in the line for 780 minutes/);
  assert.match(broken(late).join(), /movie:2 has said "extracting" for 16 minutes/);
  assert.deepEqual(broken(world({ 'subtitles.translations': { 'movie:1': entry({ phase: 'queued', askedAt: ago(13 * 60), phaseAt: ago(13 * 60), waitFrom: ago(60) }) } })), []);
});

test('a request with the subtitle engine past the time it can take, or a line held with none of CineHarbor’s at the engine for an hour, is called out', () => {
  const entry = (o: Record<string, unknown>) => ({ kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(5), phaseAt: ago(5), ...o });
  const tr = (rec: Record<string, unknown>) => broken(world({ 'subtitles.translations': rec })).join('\n');
  // A request ends within ten minutes and is sent again a minute later: one still "sending" after fifteen has nothing ending it.
  assert.match(tr({ 'movie:1': entry({ phase: 'sending', phaseAt: ago(16) }) }), /movie:1 has said "sending" for 16 minutes/);
  assert.equal(tr({ 'movie:1': entry({ phase: 'sending', phaseAt: ago(14) }) }), '');
  // A translation takes minutes: one "started" for more than six hours.
  assert.match(tr({ 'movie:1': entry({ phase: 'started', seen: 'running', phaseAt: ago(6 * 60 + 5) }) }), /movie:1 has been with the subtitle engine for 365 minutes/);
  assert.equal(tr({ 'movie:1': entry({ phase: 'started', seen: 'running', phaseAt: ago(5 * 60) }) }), '');
  // Waiting with none of CineHarbor's at the engine, the oldest for more than an hour: something else holds the engine.
  assert.match(tr({ 'movie:1': entry({ phase: 'queued', askedAt: ago(70), phaseAt: ago(70) }), 'movie:2': entry({ phase: 'queued', askedAt: ago(10), phaseAt: ago(10) }) }), /2 translations wait in the line with none of CineHarbor’s at the subtitle engine, the oldest for 70 minutes/);
  // Not while one of ours is with the engine, not under an hour, and time while subtitles were stopped does not count.
  assert.equal(tr({ 'movie:1': entry({ phase: 'queued', askedAt: ago(70), phaseAt: ago(70) }), 'movie:2': entry({ phase: 'started', phaseAt: ago(3) }) }), '');
  assert.equal(tr({ 'movie:1': entry({ phase: 'queued', askedAt: ago(50), phaseAt: ago(50) }) }), '');
  assert.equal(tr({ 'movie:1': entry({ phase: 'queued', askedAt: ago(300), phaseAt: ago(300), waitFrom: ago(20) }) }), '');
});

for (const [why, stopped] of [
  ['Stop everything', world({}, { holds: ['stop_everything'] })],
  ['a library copy', world({ 'migrate.bazarrStopped': true })],
] as const) {
  test(`a request that says "sending" or "started" for long while subtitles are stopped on purpose (${why}) is not called out: it waits on purpose, and goes on afterwards`, () => {
    const entry = (o: Record<string, unknown>) => ({ kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(5), phaseAt: ago(5), ...o });
    const rec = { 'subtitles.translations': { 'movie:1': entry({ phase: 'sending', phaseAt: ago(120) }), 'movie:2': entry({ phase: 'started', seen: 'running', phaseAt: ago(3 * 24 * 60) }) } };
    const tr = (w: StateNowInput) => broken(w).filter((b) => b.startsWith('Translations:'));
    // The same records with nothing stopped are called out (one each), and two with the engine at once is still said.
    const calm = tr(world(rec));
    assert.ok(calm.some((b) => /movie:1 has said "sending" for 120 minutes/.test(b)), calm.join('\n'));
    assert.ok(calm.some((b) => /movie:2 has been with the subtitle engine for 4320 minutes/.test(b)), calm.join('\n'));
    const during = tr({ ...stopped, get: <T>(k: string) => ((rec as Record<string, unknown>)[k] as T) ?? stopped.get<T>(k) });
    assert.ok(!during.some((b) => /has said "sending"|has been with the subtitle engine/.test(b)), during.join('\n'));
  });
}

test('right after a short break ended (no hold, the engines still starting), a translation that was running before it is not called out; once the engines are ready it is', () => {
  const stored: Record<string, unknown> = {
    'quiet.all': { phase: 'starting', at: ago(302), phaseAt: ago(1), wasPaused: false, short: { shownBy: now + 3_600_000, at: ago(302), by: now + 3_600_000 } },
    'subtitles.translations': {
      'movie:12': { kind: 'movie', id: 12, title: 'x', page: null, askedAt: ago(400), phase: 'started', phaseAt: ago(370), seen: 'running', sends: 1 },
      'movie:13': { kind: 'movie', id: 13, title: 'y', page: null, askedAt: ago(400), phase: 'sending', phaseAt: ago(370), sends: 1 },
    },
  };
  const tr = (phase: string) => broken(world(stored, { engines: { phase } })).filter((b) => /has said "sending"|has been with the subtitle engine/.test(b));
  assert.deepEqual(tr('starting'), [], 'the line has not judged yet: the engines are only starting');
  assert.deepEqual(tr('idle'), []);
  assert.equal(tr('ready').length, 2);
});

test('State now names a torrent the name fix stopped and has not started again, and marks it once a run should have started it', () => {
  const key = 'stalled.namesStopped';
  const quiet = line(world(), 'Download cleaner');
  assert.equal(quiet.state, 'nothing stopped by the name fix');
  assert.deepEqual(quiet.broken, []);
  // Ten minutes old: the next run (every half hour) has not come yet.
  const fresh = line(world({ [key]: [{ hash: 'f'.repeat(40), name: 'Made.Up.Harbour.S02E05', at: ago(10) }] }), 'Download cleaner');
  assert.equal(fresh.state, '1 torrent(s) stopped by the name fix, to be started again');
  assert.match(fresh.detail ?? '', /Made\.Up\.Harbour\.S02E05/);
  assert.equal(fresh.since, new Date(ago(10)).toISOString());
  assert.deepEqual(fresh.broken, []);
  // Older than 35 minutes, with the engines ready: a run has come and has not started it.
  const old = { [key]: [{ hash: 'f'.repeat(40), name: 'Made.Up.Harbour.S02E05', at: ago(36) }, { hash: 'e'.repeat(40), at: ago(5) }] };
  assert.equal(line(world(old), 'Download cleaner').state, '2 torrent(s) stopped by the name fix, to be started again');
  assert.equal(line(world(old), 'Download cleaner').since, new Date(ago(36)).toISOString());
  assert.deepEqual(broken(world(old)), ['Download cleaner: a torrent the name fix stopped has not been started again for over 35 minutes']);
  assert.deepEqual(broken(world({ [key]: [{ hash: 'f'.repeat(40), at: ago(35) }] })), [], 'exactly 35 minutes: not yet');
  // The engines held or not ready: no run reaches qBittorrent, the record waits for them (not marked).
  assert.deepEqual(broken(world(old, { engines: { phase: 'stopped' } })).filter((b) => b.startsWith('Download cleaner')), []);
});
test('the Translations line counts the re-times to the sound owed and out, since when; one out past 30 minutes, or owed past a day, is called out', () => {
  const entry = (o: Record<string, unknown>) => ({ kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(90), phaseAt: ago(80), phase: 'done', endedAt: ago(80), ...o });
  const out = (min: number) => ({ 'file:ab12': { kind: 'movie', id: 2, lang: 'he', total: 0, known: true, origin: 1, size: 10, act: { kind: 'retime', at: ago(min), waitFrom: ago(min), by: 'hand' } } });
  const w = world({ 'subtitles.translations': { 'movie:1': entry({ retime: { state: 'owed', owedAt: ago(70) } }) }, 'subtitles.timing': out(10) });
  const tr = line(w, 'Translations');
  assert.match(tr.state, /1 re-time owed, 1 re-time out/);
  assert.match(tr.detail ?? '', /re-time owed since .*; re-time out since /);
  assert.deepEqual(broken(w), []);
  assert.match(broken(world({ 'subtitles.timing': out(31) })).join(), /Translations: a re-time to the sound has been out for 31 minutes \(it ends within 30\)/);
  // Not while subtitles are stopped on purpose (it waits on purpose), nor while the engines are not ready.
  assert.deepEqual(broken(world({ 'subtitles.timing': out(31), 'migrate.bazarrStopped': true })).filter((x) => x.startsWith('Translations')), []);
  assert.match(broken(world({ 'subtitles.translations': { 'movie:1': entry({ retime: { state: 'owed', owedAt: ago(25 * 60) } }) } })).join(), /a re-time owed after the translation of movie:1 for 1500 minutes \(one owed for a day is dropped at the line’s next turn, and this one was not\)/);
});

test('a re-time owed past a day is not called out while subtitles are stopped on purpose or the engines are not ready, nor in the minutes the line has to drop it', () => {
  const owed = (min: number) => ({ 'subtitles.translations': { 'movie:1': { kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(min + 10), phaseAt: ago(min), phase: 'done', endedAt: ago(min), retime: { state: 'owed', owedAt: ago(min) } } } });
  const mine = (w: StateNowInput) => broken(w).filter((x) => x.includes('re-time owed'));
  assert.equal(mine(world(owed(26 * 60))).length, 1);
  assert.deepEqual(mine(world({ ...owed(26 * 60), 'migrate.bazarrStopped': true })), []);
  assert.deepEqual(mine(world(owed(26 * 60), { holds: ['quiet_all'] })), []);
  assert.deepEqual(mine(world(owed(26 * 60), { engines: { phase: 'starting' } as never })), []);
  // The line drops it at its first turn after the day (every 15 s): not called out in those minutes.
  assert.deepEqual(mine(world(owed(24 * 60 + 2))), []);
  // Dropped: nothing owed is said.
  const dropped = { 'subtitles.translations': { 'movie:1': { ...owed(26 * 60)['subtitles.translations']['movie:1'], retime: { state: 'dropped', owedAt: ago(26 * 60), at: ago(120) } } } };
  assert.deepEqual(mine(world(dropped)), []);
  assert.doesNotMatch(line(world(dropped), 'Translations').state, /owed/);
});

test('another disk at the library\'s path is marked on the library disks\' line while the engines\' start refuses it; a missing disk is not', () => {
  const w = world({}, { engines: { phase: 'error', error: 'library_disk_changed: Library' } });
  assert.deepEqual(broken(w), ["Library disks: another disk at the library's path (\"Library\")"]);
  assert.deepEqual(broken(world({}, { engines: { phase: 'error', error: 'library_disk_missing: Library' } })), []);
});

test('a library disk that cannot be told from a mounted copy of the library is said on the library disks\' line, and marked only after half an hour of it', () => {
  const say = "the library disk's id could not be read (a copy of the library is mounted too)";
  const fresh = world({}, { engines: { phase: 'error', error: 'library_disk_unknown: Library', diskUnknownSince: ago(10), diskUnknownCopy: true } });
  assert.match(line(fresh, 'Library disks').detail ?? '', new RegExp(say.replace(/[()]/g, '\\$&')));
  assert.deepEqual(broken(fresh), []);
  const long = world({}, { engines: { phase: 'error', error: 'library_disk_unknown: Library', diskUnknownSince: ago(31), diskUnknownCopy: true } });
  assert.deepEqual(broken(long), [`Library disks: ${say} for 31 minutes`]);
  // Once the start goes on, the line no longer says it.
  assert.equal(line(world({}, { engines: { phase: 'ready', diskUnknownSince: null } }), 'Library disks').detail, undefined);
});

test('the old disk of a finished library move, mounted again, is said on the move\'s line without a mark', () => {
  const w = world({ migrate: { phase: 'done', finishedAt: new Date(ago(60)).toISOString() } }, { oldDiskMounted: '/Volumes/Library old' });
  assert.match(line(w, 'Library move').detail ?? '', /old disk mounted at \/Volumes\/Library old \(it still holds a full copy; not in the library\)/);
  assert.deepEqual(broken(w), []);
  assert.equal(line(world({ migrate: { phase: 'done', finishedAt: new Date(ago(60)).toISOString() } }), 'Library move').detail, undefined);
});

test('a library disk that cannot be told says a copy of the library is mounted only when one is', () => {
  const w = world({}, { engines: { phase: 'error', error: 'library_disk_unknown: Library', diskUnknownSince: ago(31), diskUnknownCopy: false } });
  assert.equal(line(w, 'Library disks').detail, "the library disk's id could not be read");
  assert.deepEqual(broken(w), ["Library disks: the library disk's id could not be read for 31 minutes"]);
});

test('a library disk whose identity keeps changing though it is the same disk is marked, so the lead knows before the version goes to everybody', () => {
  const w = world({}, { engines: { phase: 'ready', diskLookChurn: [{ name: 'Library', times: 5 }] } });
  assert.deepEqual(broken(w), ['Library disks: the library disk\'s identity keeps changing though it is the same disk ("Library": its library folder changed 5 times in an hour under the same mount)']);
  assert.deepEqual(broken(world({}, { engines: { phase: 'ready', diskLookChurn: [] } })), []);
});

test('a start that waits for the owner to say which disk is the library disk (no id on file, a copy mounted too) is said as such, not as an id that could not be read', () => {
  const say = 'no id is on file for the library disk, and a copy of a library is mounted too: waiting for the owner to say which disk is the library\'s (Settings, the Download engines card)';
  const w = world({}, { engines: { phase: 'error', error: 'library_disk_unknown: Library', diskUnknownSince: ago(31), diskUnknownCopy: true, diskUnnoted: true } });
  assert.equal(line(w, 'Library disks').detail, say);
  assert.deepEqual(broken(w), [`Library disks: ${say}, for 31 minutes`]);
  // Any other unknown: as before.
  const plain = world({}, { engines: { phase: 'error', error: 'library_disk_unknown: Library', diskUnknownSince: ago(31), diskUnknownCopy: true, diskUnnoted: false } });
  assert.equal(line(plain, 'Library disks').detail, "the library disk's id could not be read (a copy of the library is mounted too)");
});

test("the Engines line says that the engines' host does not answer and since when; alone it is never marked as something that should never be true", () => {
  const since = Date.parse('2026-11-10T11:47:20Z');
  const silent = world({}, { hostSilent: since });
  assert.equal(line(silent, 'Engines').state, "ready; the engines' host does not answer since 11:47 UTC");
  assert.deepEqual(broken(silent), []);
  // Also when docker gave State now no answer either.
  assert.equal(line(world({}, { engines: { phase: 'not known (no answer in 5 s)' }, hostSilent: since }), 'Engines').state, "not known (no answer in 5 s); the engines' host does not answer since 11:47 UTC");
  assert.equal(line(world({}, { hostSilent: null }), 'Engines').state, 'ready');
  assert.equal(line(world(), 'Engines').state, 'ready');
});

test("a host that stopped answering on another day (UTC) is said with its date, so that 'since 23:50' is not read as tonight", () => {
  const yesterday = Date.parse('2026-11-09T23:50:10Z');
  assert.equal(line(world({}, { hostSilent: yesterday }), 'Engines').state, "ready; the engines' host does not answer since 2026-11-09 23:50 UTC");
  assert.equal(line(world({}, { hostSilent: Date.parse('2026-11-10T00:00:30Z') }), 'Engines').state, "ready; the engines' host does not answer since 00:00 UTC");
});

test('State now reads what is said of the host from memory, after its wait for docker', async () => {
  const { readStateNow } = await import('../src/system/statenow.ts');
  const since = Date.parse('2026-11-10T11:47:20Z');
  let said: { state: 'silent'; since: number } | { state: 'answers' } = { state: 'answers' };
  const d = {
    state: { get: () => null },
    stack: { holds: () => [], status: async () => ((said = { state: 'silent', since }), { phase: 'ready' }) },
    updater: { status: () => ({ state: 'idle' }) },
    organizer: { status: () => ({ phase: 'idle' }) },
    host: { said: () => said },
  };
  const lines = await readStateNow(d);
  assert.match(lines.find((l) => l.machine === 'Engines')!.state, /the engines' host does not answer since 2026-11-10 11:47 UTC$/);
  said = { state: 'answers' };
  assert.equal((await readStateNow({ ...d, stack: { ...d.stack, status: async () => ({ phase: 'ready' }) } })).find((l) => l.machine === 'Engines')!.state, 'ready');
});

test('stop and remove reads idle, then what it is doing and since when, saying that it may still be running; only an intent older than five minutes is called out', () => {
  assert.equal(line(world(), 'Stop and remove').state, 'idle');
  const stopping = world({ 'library.stopRemove': { phase: 'stopping', kind: 'movie', id: 5, title: 'Paper Lanterns', players: ['Study TV'], at: ago(1), phaseAt: ago(1) } });
  assert.equal(line(stopping, 'Stop and remove').state, 'stopping the viewing of Paper Lanterns');
  assert.equal(line(stopping, 'Stop and remove').since, new Date(ago(1)).toISOString());
  assert.match(line(stopping, 'Stop and remove').detail!, /Study TV/);
  assert.match(line(stopping, 'Stop and remove').detail!, /may still be running/);
  assert.deepEqual(broken(stopping), []);
  // With slow engines a run takes about three minutes: at four it may still be running, and is not called out.
  const slow = world({ 'library.stopRemove': { phase: 'removing', kind: 'movie', id: 5, title: 'Paper Lanterns', players: ['Den TV'], at: ago(4), phaseAt: ago(3) } });
  assert.deepEqual(broken(slow), []);
  assert.match(line(slow, 'Stop and remove').detail!, /may still be running/);
  const removing = world({ 'library.stopRemove': { phase: 'removing', kind: 'tv', id: 7, episodeId: 501, title: 'Salt Marsh', players: ['Den TV'], at: ago(6), phaseAt: ago(6) } });
  assert.equal(line(removing, 'Stop and remove').state, 'removing Salt Marsh (one episode)');
  assert.match(broken(removing).join(), /Stop and remove: .*6 minutes/);
  assert.doesNotMatch(line(removing, 'Stop and remove').detail!, /may still be running/);
});

test('the Subtitle trial line says none, or the title by its kind and number, since when and how many files; no path and no name', () => {
  assert.equal(line(world(), 'Subtitle trial').state, 'none');
  const files = ['A-wrap', 'B-isolate', 'C-moved', 'D-plain'].map((l) => `/data/Movies/Lumen Fall (2026)/Lumen Fall (2026).trial-${l}.he.srt`);
  const l = line(world({ 'subtitles.rtlTrial': { kind: 'movie', id: 7, at: ago(90), state: 'written', files, counts: {} } }), 'Subtitle trial');
  assert.equal(l.state, 'on movie:7, 4 files');
  assert.equal(l.since, new Date(ago(90)).toISOString());
  assert.deepEqual(l.broken, []);
  assert.doesNotMatch(JSON.stringify(l), /Lumen|\/data/);
});
test('a trial left on the disk for more than 14 days is called out, and so is one whose writing a restart cut and nothing has cleaned for an hour', () => {
  const rec = (min: number, state = 'written') => ({ 'subtitles.rtlTrial': { kind: 'movie', id: 9, at: ago(min), state, files: ['a', 'b', 'c', 'd'], counts: {} } });
  assert.deepEqual(broken(world(rec(14 * 24 * 60 - 1))), []);
  assert.match(broken(world(rec(14 * 24 * 60 + 1))).join(), /Subtitle trial: the trial files of movie:9 have been beside the video for 14 days \(nobody removed them: "Remove the trial files" in the title's subtitles window\)/);
  assert.equal(line(world(rec(5, 'writing')), 'Subtitle trial').state, 'on movie:9, cut in the middle of its writing');
  assert.deepEqual(broken(world(rec(59, 'writing'))), []);
  assert.match(broken(world(rec(61, 'writing'))).join(), /Subtitle trial: the writing of the trial files of movie:9 was cut 61 minutes ago and nothing has cleaned up after it/);
});

// ---- The direction marks of Hebrew subtitle files (routes/submarks.ts, docs 9.22) ----
const marksCounts = (over: Record<string, number> = {}) => ({ changed: 0, alreadyRight: 0, noHebrew: 0, skippedOdd: 0, skippedNotUtf8: 0, diskAway: 0, failed: 0, later: 0, outside: 0, gone: 0, missing: 0, ...over });
const marksRec = (over: Record<string, unknown> = {}) => ({ mode: 'wrap', phase: 'idle', why: 'daily', cursor: null, started: ago(200), movedAt: ago(190), total: 480, done: 480, counts: marksCounts(), owed: [], touched: [], ...over });
const marksBroken = (input: StateNowInput) => broken(input).filter((b) => b.startsWith('Hebrew punctuation marks'));
const DAY = 24 * 60;

test('the Hebrew punctuation marks line says the mode, the pass with how far it is and since when, how many files the last whole pass listed and its counts; no path and no title', () => {
  // Nothing stored yet: the first pass has not been set up (the round does it two minutes after Core is ready).
  assert.equal(line(world(), 'Hebrew punctuation marks').state, 'wrap, no pass yet');
  const running = line(
    world({
      'subtitles.marks': marksRec({ phase: 'running', why: 'first', cursor: '/data/Movies/Lumen Fall (2026)/Lumen Fall (2026).he.srt', started: ago(30), movedAt: ago(1), total: 480, done: 120, counts: marksCounts({ changed: 100, alreadyRight: 20 }), touched: ['/data/Movies/Lumen Fall (2026)/Lumen Fall (2026).he.srt'], owed: [{ kind: 'movie', folder: '/data/Movies/Lumen Fall (2026)', at: ago(5) }] }),
      'subtitles.marks.first': { at: ago(30), mode: 'wrap', total: 480 },
    }),
    'Hebrew punctuation marks',
  );
  assert.equal(running.state, 'wrap, a whole pass is running (first): 120 of 480 files');
  assert.equal(running.since, new Date(ago(30)).toISOString());
  assert.match(running.detail!, /so far: 100 written, 20 already right/);
  assert.match(running.detail!, new RegExp(`1 folder owed a tidy, the oldest since ${new Date(ago(5)).toISOString().replace(/[.]/g, '\\.')}`));
  assert.match(running.detail!, new RegExp(`the first whole pass began ${new Date(ago(30)).toISOString().replace(/[.]/g, '\\.')} \\(wrap, 480 files\\)`));
  assert.deepEqual(running.broken, []);
  assert.doesNotMatch(JSON.stringify(running), /Lumen|\/data/);
  const idle = line(world({ 'subtitles.marks.mode': 'off', 'subtitles.marks': marksRec({ mode: 'off', lastWhole: { at: ago(60), mode: 'off', total: 480, titles: 300, counts: marksCounts({ changed: 465, alreadyRight: 3, noHebrew: 5, skippedOdd: 2, skippedNotUtf8: 4, diskAway: 1 }) } }) }), 'Hebrew punctuation marks');
  assert.equal(idle.state, 'off, no pass running, 480 files listed');
  assert.equal(idle.since, new Date(ago(60)).toISOString());
  assert.match(idle.detail!, /the last whole pass \(off, 480 files listed in 300 titles\): 465 written, 3 already right, 5 with no Hebrew line, 2 unusual, 4 in an encoding that could not be told, 1 on a disk that was away, 0 failed, 0 left for later, 0 gone meanwhile, 0 not on the disk, 0 outside the library/);
  // A pass that waits says why and since when.
  const waiting = line(world({ 'subtitles.marks': marksRec({ phase: 'running', why: 'mode', started: ago(600), movedAt: ago(500), waiting: { why: 'viewing', since: ago(90), seenAt: ago(1) } }) }), 'Hebrew punctuation marks');
  assert.match(waiting.detail!, new RegExp(`waiting \\(somebody is watching\\) since ${new Date(ago(90)).toISOString().replace(/[.]/g, '\\.')}`));
  // A record of the version before (fewer counts) is read, its missing counts as 0.
  const old = line(world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: { changed: 470, alreadyRight: 3, skippedOdd: 2, skippedNotUtf8: 4, diskAway: 1, failed: 0, later: 0 } } }) }), 'Hebrew punctuation marks');
  assert.match(old.detail!, /470 written, 3 already right, 0 with no Hebrew line/);
});

test('a whole pass that has not moved for 24 hours with nothing holding it is called out; one that waits for a viewing, for subtitles stopped on purpose or for the engines is not', () => {
  const stuck = (over: Record<string, unknown> = {}) => ({ 'subtitles.marks': marksRec({ phase: 'running', why: 'mode', started: ago(3 * DAY), movedAt: ago(DAY + 1), total: 480, done: 200, ...over }) });
  assert.match(broken(world(stuck())).join(), /Hebrew punctuation marks: a whole pass has not finished a folder for 24 hours with nothing holding it \(200 of 480 files done\)/);
  assert.deepEqual(broken(world(stuck({ movedAt: ago(DAY - 1) }))), []);
  // Held: the round renewed its waiting note a minute ago.
  assert.deepEqual(broken(world(stuck({ waiting: { why: 'viewing', since: ago(26 * 60), seenAt: ago(1) } }))), []);
  // A waiting note nobody renewed for a quarter of an hour holds nothing: the round itself is not running.
  assert.match(broken(world(stuck({ waiting: { why: 'viewing', since: ago(26 * 60), seenAt: ago(16) } }))).join(), /with nothing holding it/);
  // Stopped on purpose, or the engines not ready: the same quiet as the Translations line.
  assert.deepEqual(marksBroken(world({ ...stuck(), 'migrate.bazarrStopped': true })), []);
  assert.deepEqual(marksBroken(world(stuck(), { holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
  assert.deepEqual(marksBroken(world(stuck(), { engines: { phase: 'starting' } })), []);
});

test('nothing waits unseen: a wait for a viewing, for Plex’s answer or for the engines that lasts three days is called out, and so is a list that cannot be read for two hours; a wait the owner made himself (stopped, locked) is not', () => {
  const waiting = (why: string, min: number, over: Record<string, unknown> = {}) => ({ 'subtitles.marks': marksRec({ phase: 'running', why: 'first', started: ago(min + 5), movedAt: ago(min + 5), total: null, done: 0, waiting: { why, since: ago(min), seenAt: ago(1) }, ...over }) });
  for (const [why, words] of [['viewing', 'somebody is watching'], ['unknown', 'whether somebody is watching cannot be told'], ['engines', 'the engines are not ready']] as const) {
    assert.deepEqual(marksBroken(world(waiting(why, 3 * DAY - 1))), [], why);
    assert.match(marksBroken(world(waiting(why, 14 * DAY))).join(), new RegExp(`a whole pass has waited 14 days because ${words}: no file is being marked meanwhile`), why);
  }
  for (const why of ['stopped', 'locked']) assert.deepEqual(marksBroken(world(waiting(why, 14 * DAY))), [], why);
  // Engines that have not been ready for 14 days, with no hold of the owner's: called out here too.
  assert.match(marksBroken(world(waiting('engines', 14 * DAY), { engines: { phase: 'error' } })).join(), /has waited 14 days because the engines are not ready/);
  assert.deepEqual(marksBroken(world(waiting('engines', 14 * DAY), { holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
  // The list: two hours, not a day.
  assert.deepEqual(marksBroken(world(waiting('list', 119))), []);
  assert.match(marksBroken(world(waiting('list', 121))).join(), /the subtitle engine’s list of files has not been read for 2 hours \(no answer, or an answer that is not a list\): no file is being marked/);
  const l = line(world(waiting('list', 121)), 'Hebrew punctuation marks');
  assert.match(l.detail!, /waiting \(the subtitle engine’s list of files cannot be read\) since/);
  // A list out of step with the library (it lists far fewer films than the films' engine holds) says how many of how many.
  const short = { 'subtitles.marks': marksRec({ phase: 'running', why: 'daily', started: ago(130), movedAt: ago(125), total: null, done: 0, waiting: { why: 'list', since: ago(121), seenAt: ago(1), short: [{ kind: 'films', listed: 17, held: 466 }] } }) };
  assert.match(marksBroken(world(short)).join(), /the subtitle engine’s lists have been out of step with the library for 2 hours \(it lists 17 films of the 466 the films’ engine holds with a file\): no whole pass can end/);
  assert.match(line(world(short), 'Hebrew punctuation marks').detail!, /waiting \(the subtitle engine’s lists are out of step with the library: it lists 17 films of the 466/);
  // A long viewing that just ended, and the lists being read slowly: the pass moved "now", nothing is called out.
  assert.deepEqual(marksBroken(world({ 'subtitles.marks': marksRec({ phase: 'running', why: 'first', started: ago(26 * 60), movedAt: ago(20), total: null, done: 0 }) })), []);
});

test('a machine that never started, and a daily pass that did not come, are called out: no record a quarter of an hour after CineHarbor started with the engines ready, and nothing running with the last whole pass three days old', () => {
  assert.deepEqual(marksBroken(world({}, { coreStartedAt: ago(14) })), []);
  assert.match(marksBroken(world({}, { coreStartedAt: ago(16) })).join(), /no pass has been set up 16 minutes after CineHarbor started with the engines ready/);
  // Not while the engines are not ready or subtitles are stopped; and not when the start time is not given.
  assert.deepEqual(marksBroken(world({}, { coreStartedAt: ago(600), engines: { phase: 'starting' } })), []);
  assert.deepEqual(marksBroken(world({}, { coreStartedAt: ago(600), holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
  assert.deepEqual(marksBroken(world()), []);
  const idle = (min: number) => ({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(min), mode: 'wrap', total: 480, counts: marksCounts({ alreadyRight: 480 }) } }) });
  assert.deepEqual(marksBroken(world(idle(3 * DAY - 1))), []);
  assert.match(marksBroken(world(idle(14 * DAY))).join(), /nothing is running and the last whole pass ended 14 days ago \(one starts every day: the round is not running\)/);
  assert.deepEqual(marksBroken(world({ ...idle(14 * DAY), 'migrate.bazarrStopped': true })), []);
});

test('a whole pass that listed fewer than half the files the whole pass before it listed is called out (a list that shrank is a list misread), 0 files too; the first note is a fact of the past and is not compared with for ever', () => {
  const after = (total: number, before: number | undefined, first: number | null = 4000) => ({
    'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total, titles: 300, films: 250, shows: 50, before, counts: marksCounts({ alreadyRight: total }) } }),
    ...(first == null ? {} : { 'subtitles.marks.first': { at: ago(9000), mode: 'wrap', total: first } }),
  });
  assert.deepEqual(marksBroken(world(after(480, 480))), []);
  assert.deepEqual(marksBroken(world(after(240, 480))), []);
  assert.match(marksBroken(world(after(239, 480))).join(), /the last whole pass listed 239 files, fewer than half of the 480 the whole pass before it listed \(the subtitle engine’s list shrank, or was misread\)/);
  assert.match(marksBroken(world(after(0, 480))).join(), /listed 0 files, fewer than half of the 480 the whole pass before it listed/);
  // A disk taken out for good: called out once, at the pass that saw it; the pass after it compares with that one.
  assert.match(marksBroken(world(after(1500, 4000))).join(), /fewer than half/);
  assert.deepEqual(marksBroken(world(after(1500, 1500))), []);
  // The first pass of all (nothing before it) is never called out for its size.
  assert.deepEqual(marksBroken(world(after(0, undefined, 0))), []);
});

test('a library with no Hebrew subtitle file is said with how many films and shows were read, so the first report tells it from a list misread; files taken by their Hebrew names under another language code are called out', () => {
  const none = world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 0, titles: 300, films: 250, shows: 50, counts: marksCounts() } }), 'subtitles.marks.first': { at: ago(61), mode: 'wrap', total: 0 } });
  assert.deepEqual(marksBroken(none), []);
  assert.equal(line(none, 'Hebrew punctuation marks').state, 'wrap, no pass running, no Hebrew subtitle files listed in 250 films and 50 shows');
  assert.match(line(none, 'Hebrew punctuation marks').detail!, /0 files listed in 300 titles: 250 films, 50 shows/);
  const byName = world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, titles: 300, films: 250, shows: 50, byName: 480, counts: marksCounts({ alreadyRight: 480 }) } }) });
  assert.match(marksBroken(byName).join(), /the subtitle engine lists 480 Hebrew-named subtitle files under another language code and none as Hebrew: they were taken by their names/);
});

test('the line says how many folders a pass wrote in still wait to be told to Plex and since when, and how many were told to nobody; counts only', () => {
  const stored = {
    'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: marksCounts({ changed: 480 }) }, scansDropped: { n: 12, at: ago(50) } }),
    'subtitles.marks.scans': [
      { kind: 'movie', folder: '/Volumes/Library Disk/CineHarbor/Movies/Lumen Fall (2026)', at: ago(55) },
      { kind: 'tv', folder: '/Volumes/Library Disk/CineHarbor/TV/Made Up Harbour/Season 01', at: ago(58) },
    ],
  };
  const l = line(world(stored), 'Hebrew punctuation marks');
  assert.match(l.detail!, new RegExp(`2 folders still to be told to Plex, the oldest since ${new Date(ago(58)).toISOString().replace(/[.]/g, '\\.')}`));
  assert.match(l.detail!, /12 folders told to nobody \(no Plex connected, or no Plex library covers them\)/);
  assert.doesNotMatch(JSON.stringify(l), /Lumen|Harbour|Volumes/);
  assert.doesNotMatch(line(world({ 'subtitles.marks': marksRec() }), 'Hebrew punctuation marks').detail ?? '', /told to Plex/);
});

test('with the marks on, files the last whole pass could not write are called out; files on a disk that was away, gone meanwhile, unusual files, old encodings and files with no Hebrew line are not, and neither is anything with the marks off', () => {
  const after = (mode: string, counts: Record<string, number>) => ({ 'subtitles.marks.mode': mode, 'subtitles.marks': marksRec({ mode, lastWhole: { at: ago(60), mode, total: Object.values(counts).reduce((a, n) => a + n, 0), counts: marksCounts(counts) } }) });
  assert.match(broken(world(after('wrap', { changed: 470, failed: 3 }))).join(), /Hebrew punctuation marks: 3 files could not be written in the last whole pass, so they are without their marks \(the next pass tries them again\)/);
  assert.deepEqual(broken(world(after('wrap', { changed: 460, diskAway: 5, skippedOdd: 2, skippedNotUtf8: 3, later: 1, gone: 4, noHebrew: 5 }))), []);
  assert.deepEqual(broken(world(after('off', { changed: 470, failed: 3 }))), []);
});

test('a subtitle file the engine names outside the library is called out, from a whole pass and from the sweep’s history rows, with counts only', () => {
  const listed = world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: marksCounts({ alreadyRight: 478, outside: 2 }) } }) });
  assert.match(marksBroken(listed).join(), /the subtitle engine lists 2 subtitle files that are not in the library \(under the downloads folder, or outside every library disk\): they were not read and not changed/);
  const seen = (min: number) => world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: marksCounts({ alreadyRight: 480 }) }, outsideSeen: { n: 7, at: ago(min) } }) });
  assert.match(marksBroken(seen(30)).join(), /the subtitle engine’s history named a subtitle file that is not in the library 7 times, last .*: nothing there was read or changed/);
  assert.deepEqual(marksBroken(seen(2 * DAY + 1)), []);
  assert.doesNotMatch(JSON.stringify(stateNow(listed)), /\.downloads\/|\/data\//);
});

test('folders owed a tidy for three days with nothing holding the round are called out; while a viewing or a stop holds it they are not', () => {
  const owed = (days: number, over: Record<string, unknown> = {}) => ({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: marksCounts({ alreadyRight: 480 }) }, owed: Array.from({ length: 200 }, (_, i) => ({ kind: 'movie', folder: `/data/Movies/${i}`, at: ago(days * DAY) })), ...over }) });
  assert.deepEqual(marksBroken(world(owed(2))), []);
  const said = marksBroken(world(owed(6)));
  assert.match(said.join(), /200 folders have been owed a tidy, the oldest for 6 days \(each is tried every two minutes: a file there is never ready\)/);
  assert.doesNotMatch(said.join(), /\/data\//);
  assert.deepEqual(marksBroken(world(owed(6, { waiting: { why: 'viewing', since: ago(30), seenAt: ago(1) } }))), []);
  assert.deepEqual(marksBroken(world(owed(6), { holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
});

test('a whole pass whose counts do not add up to its listed number is called out (files were never looked at), and so is one that left more than a tenth of its files for later; a library disk that has not answered for six hours is called out', () => {
  const after = (total: number, counts: Record<string, number>) => ({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total, counts: marksCounts(counts) } }) });
  assert.deepEqual(marksBroken(world(after(90, { changed: 80, alreadyRight: 8, missing: 2 }))), []);
  assert.match(marksBroken(world(after(90, { changed: 60 }))).join(), /the last whole pass listed 90 files and its counts add up to 60: 30 files were never looked at/);
  assert.deepEqual(marksBroken(world(after(100, { changed: 90, later: 10 }))), []);
  assert.match(marksBroken(world(after(100, { changed: 89, later: 11 }))).join(), /the last whole pass left 11 of its 100 files for later \(more than a tenth: a disk that answers slowly, or files that keep changing\)/);
  const disk = (min: number) => ({ 'subtitles.marks': marksRec({ phase: 'running', why: 'daily', started: ago(min + 5), movedAt: ago(3), total: null, done: 0, waiting: { why: 'disk', since: ago(min), seenAt: ago(1) } }) });
  assert.deepEqual(marksBroken(world(disk(359))), []);
  assert.match(marksBroken(world(disk(361))).join(), /a library disk has not answered in time for 6 hours \(it is there, and each look at it runs out of time\): its subtitle files are not being marked/);
  assert.match(line(world(disk(30)), 'Hebrew punctuation marks').detail!, /waiting \(a library disk does not answer in time\) since/);
});

test('the line says how many files each trigger marked, so it can be seen which way new files get their marks: a whole pass, a writer, the sweep, a window opened, Organize', () => {
  const l = line(world({ 'subtitles.marks': marksRec({ marked: { pass: 748, writer: 3, sweep: 12, window: 1 } }) }), 'Hebrew punctuation marks');
  assert.match(l.detail!, /files marked by each trigger since the record began: a whole pass 748, after a download, a translation or a timing act 3, the sweep of the engine’s own work 12, a subtitles window opened 1/);
  assert.doesNotMatch(line(world({ 'subtitles.marks': marksRec() }), 'Hebrew punctuation marks').detail ?? '', /each trigger/);
});

test('the library disks’ line counts the moves that wait for a title’s viewing, names no title, and calls out one that outlived its day or a start that never ended', () => {
  const wait = (at: number, more: Record<string, unknown> = {}) => ({ id: `w${at}`, kind: 'movie', ids: [1, 2], titles: ['A Secret Title', 'Another'], to: 'fast', at, tv: 'Den TV', clearSince: null, ...more });
  const w = world({ 'disks.moveWaits': [wait(ago(30)), wait(ago(90), { kind: 'tv', ids: [21] })] });
  const l = line(w, 'Library disks');
  assert.equal(l.state, '2 move(s) waiting for a viewing to end');
  assert.equal(l.since, new Date(ago(90)).toISOString());
  assert.match(l.detail ?? '', /3 title\(s\) wait until their viewing ends \(started by themselves 2 minutes after\)/);
  assert.doesNotMatch(formatStateNow(stateNow(w)), /Secret|Another|Salon/);
  assert.deepEqual(broken(w), []);
  // A running move is said first; the waits stay in the detail.
  const both = world({ 'disks.moveWaits': [wait(ago(30))], 'disks.moves': [{ id: 'm1', kind: 'tv', ids: [9], to: 'fast', startedAt: ago(5) }] });
  assert.equal(line(both, 'Library disks').state, '1 move(s) running');
  assert.match(line(both, 'Library disks').detail ?? '', /2 title\(s\) wait/);
  // The minute's check ends a wait after a day: one older than 25 hours means nothing is ending it.
  assert.deepEqual(broken(world({ 'disks.moveWaits': [wait(ago(25 * 60 + 5))] })), ['Library disks: 1 move(s) waiting for a viewing for over 25 hours (the minute’s check ends them after a day)']);
  assert.deepEqual(broken(world({ 'disks.moveWaits': [wait(ago(60), { starting: ago(40) })] })), ['Library disks: a move that waited for a viewing has been starting for 40 minutes']);
});

test('the move-all line says how far Core’s own queue is, names no title, and calls out more than one title per engine whose path points where its files are not', () => {
  const t = (id: number, kind: string, phase: string) => ({ kind, id, title: `Secret ${id}`, bytes: 1, from: '/data/TV/x', to: '/disks/fast/TV/x', phase });
  const run = (titles: unknown[], more: Record<string, unknown> = {}) => ({ id: 'm1', mode: 'move', from: 'main', to: 'fast', startedAt: ago(60), since: ago(60), stage: 'moving', titles, uuids: {}, copiedBytes: 0, copyMs: 0, ...more });
  const calm = world({ 'disks.moveAll': run([t(1, 'movie', 'old-deleted'), t(2, 'movie', 'copying'), t(3, 'tv', 'queued')]) });
  const l = line(calm, 'Library move-all');
  assert.equal(l.state, 'moving titles one at a time: 1 of 3 done');
  assert.match(l.detail ?? '', /now: a film, copying/);
  assert.doesNotMatch(formatStateNow(stateNow(calm)), /Secret/);
  assert.deepEqual(broken(calm), []);
  // Two films half-way at once: the invariant is broken.
  assert.deepEqual(broken(world({ 'disks.moveAll': run([t(1, 'movie', 'copied'), t(2, 'movie', 'copying')]) })), ['Library move-all: 2 film(s) at once are half-way between the disks (at most one title per engine may have a path whose files are not complete)']);
  // The engines' own bulk move of an older version: every title of it points at the new disk at once.
  assert.deepEqual(broken(world({ 'disks.moves': [{ id: 'j', kind: 'tv', ids: [1, 2, 3], to: 'fast', startedAt: ago(30) }] })), [
    'Library move-all: an engine moves 3 show(s) in one job (each points at the new disk before its files are there)',
  ]);
  // A cancel waiting for the engine's own move to end a title: said, and marked after 12 hours.
  const back = run([], { mode: 'back', stage: 'stopping', engines: { tv: { state: 'watching', since: ago(13 * 60) } } });
  assert.equal(line(world({ 'disks.moveAll': back }), 'Library move-all').state, 'bringing everything back: stopping the engines\u2019 own move');
  assert.deepEqual(broken(world({ 'disks.moveAll': back })), ['Library move-all: waiting for an engine\u2019s own move to end a title for 780 minutes']);
  // Nothing at all: no line.
  assert.equal(stateNow(world({})).some((x) => x.machine === 'Library move-all'), false);
});

test('the Hebrew punctuation marks line says how many files had their end punctuation at the start of the lines and how many lines were moved, and how many were put back with the marks off; counts only, and they are not counted as files of the list', () => {
  const on = line(world({ 'subtitles.marks': marksRec({ lastWhole: { at: ago(60), mode: 'wrap', total: 480, counts: marksCounts({ changed: 470, alreadyRight: 10, flipped: 12, moved: 900 }) }, moves: { files: 14, lines: 950, backFiles: 0, backLines: 0 } }) }), 'Hebrew punctuation marks');
  assert.match(on.detail!, /the last whole pass found 12 files with the end punctuation at the start of the lines, and moved it to the end in 900 lines/);
  assert.match(on.detail!, /end punctuation moved since the record began: to the end of the line in 14 files \(950 lines\), put back at the start in 0 files \(0 lines\)/);
  // 470 + 10 is the list: the files and lines moved are told beside the ends, not among them.
  assert.deepEqual(on.broken, []);
  const off = line(world({ 'subtitles.marks.mode': 'off', 'subtitles.marks': marksRec({ mode: 'off', phase: 'running', why: 'mode', started: ago(10), movedAt: ago(1), done: 40, counts: marksCounts({ changed: 40, flipped: 3, moved: 200 }) }) }), 'Hebrew punctuation marks');
  assert.match(off.detail!, /so far put the end punctuation back at the start of 200 lines in 3 files, as they had it/);
  // A library with nothing flipped says nothing of it.
  assert.doesNotMatch(line(world({ 'subtitles.marks': marksRec() }), 'Hebrew punctuation marks').detail ?? '', /punctuation/);
});

test('a Plex folder on a gone disk is a State now line with counts only, and a removal that never ends is called out', () => {
  const rec = { lookedAt: ago(1), look: { state: 'found', folders: 2, sections: 2 }, last: { phase: 'ended', at: ago(30), endedAt: ago(30), outcome: 'done', scanAsked: true } };
  const l = line(world({ 'plex.goneFolders': rec }), 'Plex folders on a gone disk');
  assert.match(l.state, /^2 folder\(s\) in 2 Plex libraries on a disk that is gone/);
  assert.match(l.detail!, /the last removal: done, scan asked/);
  assert.deepEqual(l.broken, []);
  const stuck = broken(world({ 'plex.goneFolders': { ...rec, last: { phase: 'removing', at: ago(10) } } }));
  assert.match(stuck.join(), /Plex folders on a gone disk: a removal of a Plex folder has been running for more than 5 minutes/);
  // Never looked at: no line (a quiet install's list stays as it was).
  assert.equal(stateNow(world()).find((x) => x.machine === 'Plex folders on a gone disk'), undefined);
});

test('the Alerts line says when its last round ran and a library disk that is away, and marks one away long and never told', () => {
  // Nov 26: "watching: engines" two minutes after the engines were ready again read like a stuck alert; it was only
  // the record of the round before (one every five minutes). The line now says when that round ran.
  const told = line(world({ 'health.roundAt': ago(3), 'alerts.diskAway': { since: ago(12), disks: ['Alder Media'], toldAt: ago(9) } }), 'Alerts');
  assert.match(told.detail ?? '', /last round 11:57 UTC \(every 5 minutes\)/);
  assert.match(told.detail ?? '', /a library disk away since 11:48 UTC, told at 11:51 UTC/);
  assert.ok(!(told.detail ?? '').includes('Alder'), 'no disk name in State now');
  assert.deepEqual(told.broken, []);
  const counting = line(world({ 'alerts.diskAway': { since: ago(2), disks: ['Alder Media'] } }), 'Alerts');
  assert.match(counting.detail ?? '', /a library disk away since 11:58 UTC, not told yet \(told after 3 minutes\)/);
  assert.deepEqual(counting.broken, []);
  const late = line(world({ 'alerts.diskAway': { since: ago(15), disks: ['Alder Media'] } }), 'Alerts');
  assert.deepEqual(late.broken, ['a library disk has been away for 15 minutes and its message was not sent (it goes after 3)']);
});

test('a translation put back as lost while its jobs keep ending failed, or a search of the sites for English out for long, is called out', () => {
  const entry = (o: Record<string, unknown>) => ({ kind: 'movie', id: 1, title: 'x', page: null, askedAt: ago(5), phaseAt: ago(5), ...o });
  const tr = (rec: Record<string, unknown>) => broken(world({ 'subtitles.translations': rec })).join('\n');
  assert.match(tr({ 'movie:1': entry({ phase: 'queued', lost: 2, failedUnder: 2 }) }), /movie:1 was put back in the line 2 times while its jobs ended failed/);
  assert.match(tr({ 'movie:1': entry({ phase: 'failed', reason: 'translation_cut', endedAt: ago(1), failedUnder: 2 }) }), /movie:1 was put back/);
  assert.equal(tr({ 'movie:1': entry({ phase: 'queued', lost: 1, failedUnder: 1 }) }), '');
  assert.match(tr({ 'movie:1': entry({ phase: 'queued', enSearch: { state: 'out', at: ago(11), tries: 1 } }) }), /movie:1 has searched the subtitle sites for English for 11 minutes/);
  assert.equal(tr({ 'movie:1': entry({ phase: 'queued', enSearch: { state: 'out', at: ago(4), tries: 1 } }) }), '');
});

test('State now says what the last start did with the menu bar icon, and since when, and never calls a broken icon something that should never be', () => {
  assert.equal(stateNow(world()).find((l) => l.machine === 'Menu bar icon'), undefined, 'no icon looked at (not a Mac): no line');
  const w = world({}, { menuBar: { state: 'could not be put in place: launchctl timed out', since: new Date(ago(5)).toISOString() } });
  assert.equal(line(w, 'Menu bar icon').state, 'could not be put in place: launchctl timed out');
  assert.equal(line(w, 'Menu bar icon').since, new Date(ago(5)).toISOString());
  assert.deepEqual(broken(w), []);
});

test('a site or pack torrent in error for over an hour is called out, with its name and its tries', () => {
  const rec = { hash: 'ab', name: 'Maple.Lane.S01-S05.1080p.WEB-GRP', why: 'error', since: ago(39 * 60), seenAt: ago(1), phase: 'waiting', at: ago(30), tries: 3 };
  const w = world({ 'downloads.mend': { ab: rec } });
  assert.equal(line(w, 'Torrents being mended').state, '1 followed');
  assert.match(broken(w).join(), /Torrents being mended: 1 site or pack torrent\(s\) in error for over an hour \(Maple\.Lane.*39 h, 3 tries/);
  // Noted a few minutes ago: a line, nothing called out. Engines held on purpose: nothing called out either.
  assert.deepEqual(broken(world({ 'downloads.mend': { ab: { ...rec, since: ago(10) } } })), []);
  assert.deepEqual(broken(world({ 'downloads.mend': { ab: rec }, 'quiet.all': { phase: 'stopped' } }, { holds: ['stop_everything'], engines: { phase: 'idle' } })), []);
});
