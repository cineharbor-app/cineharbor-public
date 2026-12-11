// The second pass over the disk erase, after its independent check (15 November 2026): what the check found, each as
// a test that failed before its fix, and one test for each live guard that no test held. The Mac is made up
// (erasemac.ts); no test here starts docker or the Mac's tool.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { ask, eraseIt, settle, setup, ERASE, ERASE_PENDING, LIBRARY_ID, NEW_ID, OLD_MOUNTED_ID, SSD_ID } from './erasemac.ts';
import { MAC, SSD, container, efi, libraryEntry, oldEntry, parts, volume, whole, s, n } from './ownerdisks.ts';
import { eraseActive, eraseHolds, ERASE_STALE } from '../src/system/diskeraserules.ts';
import { apiRoutes } from '../src/routes/api.ts';
import { stackRoutes } from '../src/routes/stack.ts';
import { openDb } from '../src/db.ts';
import { SettingsStore } from '../src/settings.ts';
import { StateStore } from '../src/discovery/candidates.ts';
import { LibraryDisks } from '../src/system/librarydisks.ts';

type Env = ReturnType<typeof setup>;
type Ask = (c: string, a: string[], ms: number) => Promise<{ code: number | null; out: string }>;
const notes = (env: Env) => env.state.get<{ uuid: string }[]>(ERASE_PENDING) ?? [];
const running = (env: Env) => ['checking', 'erasing', 'looking'].includes(env.rec()?.phase ?? '');
const APFS = '41504653-0000-11AA-AA11-00306543ECAC';
/** The list's entries of an APFS disk with one volume: its real disk with the store, and the container. */
const apfsDisk = (real: string, made: string, name: string, uuid: string, part: string) => [
  whole(real, parts(efi(`${real}s1`), `<dict>${s('Content', 'Apple_APFS')}${s('DeviceIdentifier', `${real}s2`)}${s('DiskUUID', part)}${n('Size', 1000000000000)}</dict>`), 1000204886016),
  container(made, `${real}s2`, volume(`${made}s1`, name, uuid, { content: APFS, size: 1e12, mount: `/Volumes/${name}` })),
];

// ── H1: an end of the Mac's tool with no exit code told nothing ──

test('a tool that ended with no exit code (ended by a signal) is never "the Mac did not erase it": the look decides, and the note stays', async () => {
  const env = setup();
  // The client program is killed; the Mac's own service may go on and erase a little later.
  env.mac.tool = async () => ({ code: null, said: '' });
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'unknown');
  assert.equal((env.rec() as unknown as { toolEnd: { seen: boolean } }).toolEnd.seen, false, 'an end with no code was written down as seen');
  assert.equal(notes(env).length, 1);
  assert.equal(await env.erase.pendingAt('/Volumes/Spare SSD'), true, 'the disk could be added while the Mac may still erase it');
  // The service finishes the erase now: a read of the card finds the new volume.
  env.mac.eraseNow(['eraseVolume', 'APFS', 'Library 2', SSD_ID]);
  (env.erase as unknown as { lateLook: unknown }).lateLook = null;
  assert.equal(((await env.erase.status()).job as { phase: string }).phase, 'done');
});

test('a tool that ended with no exit code and did erase is done at the first look', async () => {
  const env = setup();
  env.mac.tool = async (argv) => (env.mac.eraseNow(argv), { code: null, said: '' });
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
  assert.deepEqual(notes(env), []);
});

test('an end with no exit code that an earlier run of Core wrote down as seen is not "the Mac did not erase it" after a restart either', async () => {
  const env = setup();
  env.mac.tool = () => new Promise(() => {});
  const view = await ask(env);
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => env.rec()?.phase === 'erasing', 200);
  // As the version before this fix stored it.
  env.state.set(ERASE, { ...env.rec(), phase: 'looking', lookAt: env.mac.t, toolEnd: { seen: true, code: null, at: env.mac.t } });
  env.again();
  await env.erase.resume();
  await settle(() => !running(env), 4000);
  assert.equal(env.rec()?.phase, 'unknown');
  assert.equal(notes(env).length, 1);
});

test('a tool that could not be started is not known either: its words are kept, the note stays, nothing says "not erased"', async () => {
  const env = setup();
  env.mac.tool = () => Promise.reject(new Error('spawn diskutil ENOENT'));
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'unknown');
  assert.match(String((env.rec() as unknown as { said: string }).said), /could not be started: spawn diskutil ENOENT/);
  assert.equal(notes(env).length, 1);
});

test('a tool seen to end with a number other than 0, the old volume as it was: still "the Mac did not erase it", the note gone', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 1, said: 'Error: -69888: Couldn\'t unmount disk' });
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'failed');
  assert.deepEqual(notes(env), []);
});

// ── L1: a name of spaces only is no name ──

test('a disk whose name is only spaces is a disk with no name: typing nothing confirms nothing, the word does', async () => {
  const env = setup();
  env.mac.vol(SSD_ID)!.name = ' ';
  const view = await ask(env);
  assert.equal(view.state, 'ready');
  assert.equal(view.show!.name, null, 'the page is told a name of one space');
  assert.throws(() => env.erase.start({ token: view.token, typed: '', name: 'Library 2' }), /erase_wrong_name/);
  assert.throws(() => env.erase.start({ token: (view as { token: string }).token, typed: ' ', name: 'Library 2' }), /erase_question_old/);
  await settle(() => !running(env));
  assert.deepEqual(env.mac.erased, []);
  const again = await ask(env);
  assert.throws(() => env.erase.start({ token: again.token, typed: ' ', name: 'Library 2' }), /erase_wrong_name/);
  const word = await ask(env);
  assert.equal(env.erase.start({ token: word.token, typed: 'Erase', name: 'Library 2' }).ok, true);
  await settle(() => !running(env));
});

test('the typed name is compared as it is: two spaces typed inside a name that has one are not that name', async () => {
  const env = setup();
  const view = await ask(env);
  assert.throws(() => env.erase.start({ token: view.token, typed: 'Spare  SSD', name: 'Library 2' }), /erase_wrong_name/);
  await settle(() => !running(env));
  assert.deepEqual(env.mac.erased, []);
});

// ── L2: Core itself asks no question about a disk that bears a library disk's name ──

/** Another disk named like the library disk (in the letters given), mounted by the Mac at "/Volumes/Library Disk 1". */
function twinNamed(env: Env, name: string) {
  const { mac } = env;
  mac.vols.push({ uuid: OLD_MOUNTED_ID, device: 'disk5s2', mount: '/Volumes/Library Disk 1', name, fs: 'hfs', size: 24e12, whole: 'disk5', used: 5e6, dev: 51 });
  mac.entries = [...MAC, libraryEntry({}), whole('disk5', parts(efi('disk5s1'), volume('disk5s2', name, OLD_MOUNTED_ID, { mount: '/Volumes/Library Disk 1', part: 'D-OLD' }))), ...apfsDisk('disk6', 'disk7', 'Spare SSD', SSD_ID, 'D-SSD')];
  mac.dirs['/Volumes'] = ['Library Disk', 'Spare SSD', 'Library Disk 1'];
}

test('the question is never asked about a disk that bears a library disk\'s name (in any case of letters): it is renamed first', async () => {
  for (const name of ['Library Disk', 'library disk']) {
    const env = setup();
    twinNamed(env, name);
    const view = await ask(env, OLD_MOUNTED_ID);
    assert.deepEqual([view.state, view.code, view.data], ['refused', 'erase_name_like_library', { name: 'Library Disk' }], name);
    // Another disk beside it is still asked about.
    assert.equal((await ask(env)).state, 'ready');
  }
});

test('a disk that takes a library disk\'s name between the question and the check is not erased', async () => {
  const env = setup();
  const view = await ask(env);
  env.mac.vol(SSD_ID)!.name = 'Library Disk';
  env.mac.entries = [...MAC, libraryEntry({}), oldEntry(), ...apfsDisk('disk6', 'disk7', 'Library Disk', SSD_ID, 'D-SSD').map((x) => x.replace('/Volumes/Library Disk<', '/Volumes/Spare SSD<'))];
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => !running(env));
  assert.equal(env.rec()?.phase, 'refused');
  assert.deepEqual(env.mac.erased, []);
});

// ── L3: a container that mounts a folder above the disk uses the disk too ──

test('a container that mounts a parent of the disk\'s mount (all of /Volumes) uses the disk: nothing is erased', async () => {
  const env = setup();
  env.mac.dockerMounts.push('/Volumes');
  const view = await ask(env);
  assert.deepEqual([view.state, view.code], ['refused', 'erase_used_by_mount']);
});

// ── L9: live guards that no test held ──

/** Runs an erase of the spare disk and lets `fn` change the Mac right before the check's LAST read of the list. */
async function atLastList(fn: (env: Env) => void): Promise<Env> {
  const env = setup();
  const view = await ask(env);
  const m = env.erase as unknown as { ask: Ask };
  const real = m.ask;
  let lists = 0;
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  m.ask = (c, a, ms) => {
    // (The kernel's mounts are asked a moment before the list: the change comes before both.)
    if ([c, ...a].join(' ') === 'df -kP' && ++lists === 2) fn(env);
    return real(c, a, ms);
  };
  await settle(() => !running(env));
  return env;
}

test('the library disk dropping off between the check\'s reads, seen only in the last list: nothing is erased', async () => {
  const env = await atLastList((e) => {
    e.mac.vol(LIBRARY_ID)!.mount = null;
    e.mac.entries = [...MAC, libraryEntry({ mount: null }), oldEntry(), ...SSD];
  });
  assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_library_not_seen']);
  assert.deepEqual(env.mac.erased, []);
});

test('a second volume with the library disk\'s id appearing in the last list: nothing is erased', async () => {
  const env = await atLastList((e) => {
    e.mac.entries = [...MAC, libraryEntry({}), whole('disk5', parts(efi('disk5s1'), volume('disk5s2', 'Copy', LIBRARY_ID, { mount: null, part: 'D-OLD' }))), ...SSD];
  });
  assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_twin_library']);
  assert.deepEqual(env.mac.erased, []);
});

test('under Stop everything, Plex\'s process question that prints words with exit code 1 is no proof that Plex does not run', async () => {
  const env = setup();
  env.state.set('quiet.all', { phase: 'stopped' });
  env.w.holds = ['stop_everything'];
  env.w.engines = { phase: 'idle', busy: false };
  env.mac.containerState = 'exited';
  env.mac.pgrep = { code: 1, out: 'pgrep: something went wrong\n' };
  assert.equal((await ask(env)).code, 'erase_plex_not_stopped');
  env.mac.pgrep = { code: 1, out: '' };
  assert.equal((await ask(env)).state, 'ready');
});

test('the census is kept by ids, not by names: another disk gone after the act is missing even when a disk of its name is listed', async () => {
  const env = setup();
  env.mac.tool = async (argv) => {
    env.mac.eraseNow(argv);
    // The old disk is gone; another disk with its name (and its partition's id) and another volume id is there.
    env.mac.entries = [...MAC, libraryEntry({}), oldEntry({ uuid: 'ABABABAB-7777-4777-8777-ABABABABABAB' }), ...apfsDisk('disk6', 'disk7', 'Library 2', NEW_ID, 'D-SSD')];
    return { code: 0, said: 'Finished erase' };
  };
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'unknown');
  assert.deepEqual((env.rec() as unknown as { missing: string[] }).missing, ['Library Disk old']);
  assert.equal(notes(env).length, 1);
});

test('after "not known", a volume of the asked name on ANOTHER real disk of the same model does not end it by a read of the card', async () => {
  const env = setup();
  // No other outside disk at the erase: the census holds the library disk and the spare one only.
  env.mac.noOld = true;
  env.mac.tool = async () => ({ code: 0, said: '' });
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'unknown');
  // The spare disk's volume is no longer listed (its real disk still is); a twin of its model, already named
  // "Library 2", is plugged in in the old disk's place.
  env.mac.vols = env.mac.vols.filter((v) => v.uuid !== SSD_ID);
  env.mac.vols.push({ uuid: NEW_ID, device: 'disk8s1', mount: '/Volumes/Library 2', name: 'Library 2', fs: 'apfs', size: 1e12, whole: 'disk5', used: 1e6, dev: 71 });
  env.mac.wholes.disk5 = { ...env.mac.wholes.disk6 };
  env.mac.more = [apfsDisk('disk6', 'disk7', 'x', SSD_ID, 'D-SSD')[0], ...apfsDisk('disk5', 'disk8', 'Library 2', NEW_ID, 'D-TWIN')];
  env.mac.dirs['/Volumes'] = ['Library Disk', 'Library 2'];
  (env.erase as unknown as { lateLook: unknown }).lateLook = null;
  // The look itself would call it done (the name, the format, the size and the model are right)…
  const judged = await (env.erase as unknown as { judge: (r: unknown) => Promise<{ v: string }> }).judge(env.rec());
  assert.equal(judged.v, 'done', 'the made-up twin is not one the look would take: this test tests nothing');
  // …but it is not on the disk that was erased.
  assert.equal(((await env.erase.status()).job as { phase: string }).phase, 'unknown');
  assert.equal(notes(env).length, 1);
});

// ── L9 (the routes), L8 ──

test('a disk with an erase pending is not made the library\'s folder by a choice in Settings, and "This is the library disk now" is refused for it too', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-erase2-'));
  const db = openDb(':memory:');
  const settings = new SettingsStore(db);
  settings.update({ libraryRoot: path.join(tmp, 'Library', 'CineHarbor'), setupComplete: true });
  const asked: string[] = [];
  let pending = true;
  const erasePending = async (m: string) => (asked.push(m), pending);
  const app = Fastify();
  await app.register(apiRoutes, { settings, state: new StateStore(db), erasePending });
  const patch = (libraryRoot: string) => app.inject({ method: 'PATCH', url: '/api/settings', payload: { libraryRoot } });
  const no = await patch('/Volumes/Spare SSD/CineHarbor');
  assert.deepEqual([no.statusCode, no.json().error], [409, 'erase_pending']);
  assert.deepEqual(asked, ['/Volumes/Spare SSD']);
  assert.notEqual(settings.get().libraryRoot, '/Volumes/Spare SSD/CineHarbor');
  // With no erase pending the choice goes on to the route's usual checks.
  pending = false;
  assert.notEqual((await patch('/Volumes/Spare SSD/CineHarbor')).json().error, 'erase_pending');
  await app.close();

  // The engines' card: a disk at the library's place whose erase is pending is not adopted as the library disk.
  const adopted: string[] = [];
  const stack = { adoptDisk: async (root: string) => void adopted.push(root) };
  const mem = new Map<string, unknown>();
  for (const answer of [true, new Error('the Mac did not answer'), false] as const) {
    const s2 = Fastify();
    await s2.register(stackRoutes, {
      stack: stack as never, secrets: { get: () => ({}) } as never, settings: { get: () => ({}) } as never, state: { get: (k: string) => mem.get(k) ?? null } as never,
      erasePending: async (m: string) => {
        asked.push(m);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    const r = await s2.inject({ method: 'POST', url: '/api/stack/adopt-disk', payload: { root: '/Volumes/Library Disk/CineHarbor', uuid: 'VOL-B' } });
    assert.deepEqual([r.statusCode, r.json().error], answer === false ? [200, undefined] : [409, 'erase_pending'], String(answer));
    assert.equal(asked.at(-1), '/Volumes/Library Disk');
    await s2.close();
  }
  assert.deepEqual(adopted, ['/Volumes/Library Disk/CineHarbor']);
});

test('an erase that begins while Add waits for the Mac refuses that Add: the disk is not added beside a running erase', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-erase2-'));
  const mount = path.join(tmp, 'Other');
  const env = setup();
  let st = { libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: [] as unknown[], newItemsDisk: 'main' };
  const calls: string[] = [];
  const stack = { holds: () => [], applyAndWait: async () => void calls.push('apply'), noteExtraDisk: () => void calls.push('note'), refusesLibraryDisk: () => false, rememberedDisks: () => [{ root: st.libraryRoot, uuid: LIBRARY_ID, extra: false }], engines: () => ({}) };
  const d = new LibraryDisks({ get: () => st, update: (p: Partial<typeof st>) => void (st = { ...st, ...p }) } as never, stack as never, env.state as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as never, {
    listDisks: async () => [{ device: '/dev/x', mountPoint: mount, name: 'Other', sizeBytes: 1e12, usedBytes: 1, availableBytes: 1e12, external: true, libraryRoot: '', fsType: 'apfs', readOnly: false }],
    diskList: async () => [],
    erasePending: async () => false,
    // While the Mac is asked which volume this is, an erase of another disk begins.
    volumeInfo: async () => (env.state.set(ERASE, { id: 'r1', phase: 'checking', startedAt: Date.now() }), { uuid: 'EEEEEEEE-5555-4555-8555-EEEEEEEEEEEE', name: 'Other' }),
  });
  await assert.rejects(() => d.add(mount), /disk_erase_running/);
  assert.deepEqual(calls, []);
  assert.deepEqual(st.libraryDisks, []);
});

// ── L6: a record left active for longer than the machine can take no longer holds everything else ──

test('a record left active for longer than the erase can ever take no longer keeps an update or Stop everything waiting; it still refuses every change of the disks', () => {
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) ?? null) as T | null };
  const now = 1_700_000_000_000;
  assert.equal(ERASE_STALE, (4 + 10 + 30 + 15) * 60_000);
  for (const phase of ['checking', 'erasing', 'looking']) {
    mem.set(ERASE, { id: 'r1', phase, startedAt: now - 44 * 60_000 });
    assert.deepEqual([eraseActive(state), eraseHolds(state, now)], [true, true], phase);
    mem.set(ERASE, { id: 'r1', phase, startedAt: now - ERASE_STALE });
    assert.deepEqual([eraseActive(state), eraseHolds(state, now)], [true, true], phase);
    mem.set(ERASE, { id: 'r1', phase, startedAt: now - ERASE_STALE - 1 });
    assert.deepEqual([eraseActive(state), eraseHolds(state, now)], [true, false], phase);
    // A record with no time on it (written by hand, or broken): it holds — a doubt is not a release.
    mem.set(ERASE, { id: 'r1', phase });
    assert.equal(eraseHolds(state, now), true);
  }
  for (const phase of ['done', 'failed', 'unknown', 'refused']) {
    mem.set(ERASE, { id: 'r1', phase, startedAt: now });
    assert.deepEqual([eraseActive(state), eraseHolds(state, now)], [false, false], phase);
  }
  mem.delete(ERASE);
  assert.equal(eraseHolds(state, now), false);
  // The server: the updater's wait and the start of a stop go by the aged question; Organize's scan and every change
  // of the library's disks by the plain one.
  const server = fs.readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(server, /\(eraseHolds\(new StateStore\(db\)\) \? 'disk_erase_running' : null\);\n    quiet = new QuietAll\(/);
  // One answer for the update and the disk placement stage's restarts (`updateBusy`).
  assert.match(server, /const updateBusy = \(\) => \(organizer\.status\(\)\.phase === 'applying' \? 'organize_running' : eraseHolds\(new StateStore\(db\)\) \? 'disk_erase_running' : selfTestBusy\(\)\);/);
  assert.match(server, /updater\.setBusyCheck\(updateBusy\);/);
  assert.match(server, /organizer\.scanRefused = \(\) => \(eraseActive\(new StateStore\(db\)\) \? 'disk_erase_running' : null\);/);
  assert.match(server, /stackRoutes, \{[^}]*erasePending: \(m\) => diskErase\.pendingAt\(m\)/);
  // State now and the report are handed the erase, what the silent engines said and the kept answers' counts (and what is on disk): a
  // merge that drops one of these loses a line of State now with no other test failing.
  assert.equal((server.match(/readStateNow\(\{[^}]*erase: diskErase, silent: \(\) => silent\.said\(\), kept: \(\) => kept\.counts\(\), keptDisk: \(\) => kept\.diskSaid\(\) \}\)/g) ?? []).length, 2);
  assert.equal((server.match(/buildDiagnostics\(\{[^}]*erase: diskErase, silent: \(\) => silent\.said\(\), kept: \(\) => kept\.counts\(\), keptDisk: \(\) => kept\.diskSaid\(\) \}\)/g) ?? []).length, 2);
  assert.match(server, /stackRoutes, \{[^}]*\bsilent, kept, erasePending/);
  assert.match(server, /libraryRoutes, \{[^}]*\bsilent, kept \}/);
});
