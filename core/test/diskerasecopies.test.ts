// The erase's third pass (15 November 2026), before a disk that holds a copy of the library may be erased: what the
// two independent checks left, each as a test that failed before its change. The Mac is made up (erasemac.ts); no
// test here starts docker or the Mac's tool.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ask, eraseIt, settle, setup, ERASE, ERASE_LOG, ERASE_PENDING, LIBRARY_ID, SSD_ID } from './erasemac.ts';
import { MAC, OWNER_EXTERNAL, OWNER_LIST, container, efi, libraryEntry, n, oldEntry, parts, s as str, volume, whole } from './ownerdisks.ts';
import { ERASE_LIBRARY_COPIES, moveSourceOf, namedLike } from '../src/system/diskeraserules.ts';
import { diskEraseLines } from '../src/system/diagnostics.ts';
import { libraryCopy, parsePlainList, readCopy, type ListedVolume } from '../src/system/disks.ts';
import { LibraryDisks } from '../src/system/librarydisks.ts';
import { DiskErase } from '../src/system/diskerase.ts';

type Env = ReturnType<typeof setup>;
const running = (env: Env) => ['checking', 'erasing', 'looking'].includes(env.rec()?.phase ?? '');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-erasecopies-'));
const mnt = (name: string) => path.join(tmp, name);
// One name in the two spellings a pointed letter has: as one letter, and as a letter with its mark after it.
const ONE = 'Sparé SSD';
const TWO = 'Sparé SSD';

/** The Library disks card over made-up mounted disks (real folders under a temp folder) and the Mac's list as given. */
function card(disks: string[], listed: ListedVolume[] | null, o: { extra?: { slug: string; name: string; root: string }[]; state?: Env['state'] } = {}) {
  const env = setup();
  const st = { libraryRoot: '/Volumes/Library Disk/CineHarbor', libraryDisks: o.extra ?? [], newItemsDisk: 'main' };
  const stack = {
    holds: () => [],
    engines: () => ({ radarr: { get: async () => [] }, sonarr: { get: async () => [] } }),
    refusesLibraryDisk: () => false,
    rememberedDisks: () => [{ root: '/Volumes/Library Disk/CineHarbor', uuid: LIBRARY_ID, extra: false }],
  };
  const d = new LibraryDisks({ get: () => st, update: () => {} } as never, stack as never, (o.state ?? env.state) as never, () => {}, { ensure: async () => {}, scan: async () => {} });
  Object.assign(d as never, {
    listDisks: async () => disks.map((name) => ({ device: '/dev/x', mountPoint: mnt(name), name, sizeBytes: 1e12, usedBytes: 1, availableBytes: 1e12, external: true, libraryRoot: '', fsType: 'apfs', readOnly: false })),
    diskList: async () => listed,
    hardlinks: () => true,
  });
  const rows = async () => (await d.list()).candidates as unknown as { name: string; reason: string | null; erase: unknown; sameNameAs: string | null }[];
  return { d, rows, env };
}
/** The owner's list with the spare disk's volume at this test's folder, under the name given. */
const spareAt = (folder: string, name = 'Spare SSD') => parsePlainList(OWNER_LIST, OWNER_EXTERNAL)!.map((v) => (v.name === 'Spare SSD' ? { ...v, name, mountPoint: mnt(folder) } : v));

// ── C1: a disk that bears a library disk's name ──

test('a library disk that takes the asked disk\'s name between the question and the check: nothing is erased, and the words are of a shared name', async () => {
  const env = setup();
  const view = await ask(env);
  assert.equal(view.state, 'ready');
  env.mac.vol(LIBRARY_ID)!.name = 'Spare SSD';
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => !running(env));
  assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_name_like_library']);
  assert.deepEqual(env.mac.erased, []);
});

test('a disk named like a library disk has its own words, not those of two disks with one mark', async () => {
  const env = setup();
  env.mac.vol(LIBRARY_ID)!.name = 'Spare SSD';
  const view = await ask(env);
  assert.deepEqual([view.state, view.code, view.data], ['refused', 'erase_name_like_library', { name: 'Spare SSD' }]);
});

test('names are compared in one spelling of pointed letters and without the case of letters, by one rule for the row and for the question', async () => {
  assert.equal(namedLike(TWO, ['Library Disk', ONE]), ONE);
  assert.equal(namedLike(ONE.toUpperCase(), [TWO]), TWO);
  assert.equal(namedLike(` ${ONE} `, [ONE]), ONE);
  assert.equal(namedLike('Spare SSD', [ONE]), null);
  assert.equal(namedLike(null, [ONE]), null);
  assert.equal(namedLike('', ['']), null);
  // Core's question: the library disk's volume bears the name in one spelling, the asked disk in the other.
  const env = setup();
  env.mac.vol(LIBRARY_ID)!.name = ONE;
  env.mac.vol(SSD_ID)!.name = TWO;
  assert.equal((await ask(env)).code, 'erase_name_like_library');
});

test('the row offers no erase for a disk the question would refuse for its name: a library disk\'s name in the other spelling, or the name a library disk has in the settings', async () => {
  fs.mkdirSync(mnt('Spelled'), { recursive: true });
  const extra = [{ slug: 'second', name: ONE, root: path.join(tmp, 'second-root') }];
  const c = card(['Spelled'], spareAt('Spelled', TWO), { extra });
  assert.deepEqual((await c.rows()).map((r) => [r.reason, r.erase, r.sameNameAs]), [['disk_same_name', null, ONE]]);
  // A name that is no library disk's: offered as before.
  const plain = card(['Spelled'], spareAt('Spelled'), { extra });
  assert.deepEqual((await plain.rows()).map((r) => [r.reason, r.erase]), [[null, { key: SSD_ID }]]);
});

// ── C2: a container's folder written with a slash at its end, and "/" itself ──

test('a container that mounts "/", or all of /Volumes written with or without a slash at its end, uses the disk: nothing is erased', async () => {
  for (const bind of ['/', '/Volumes/', '/Volumes', '/Volumes/Spare SSD/', '/Volumes/Spare SSD/films/', '//']) {
    // What a container really mounts, and what the compose file says: each alone.
    const real = setup();
    real.mac.dockerMounts.push(bind);
    assert.deepEqual([(await ask(real)).state, (await ask(real)).code], ['refused', 'erase_used_by_mount'], `mounted: ${bind}`);
    const written = setup();
    written.w.compose!.binds.push(bind);
    assert.equal((await ask(written)).code, 'erase_used_by_mount', `in the compose file: ${bind}`);
  }
  // A folder beside the disk whose name only begins the same, and a library folder with a slash at its end, use nothing of it.
  const beside = setup();
  beside.mac.dockerMounts.push('/Volumes/Spare SSD 2/', '/Volumes/Library Disk/CineHarbor/');
  assert.equal((await ask(beside)).state, 'ready');
});

// ── C3: the report says an end of the tool that told nothing ──

test('the report tells an end of the tool with no exit code from an end that was never seen, with how long after the act it came', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: null, said: '' });
  await eraseIt(env);
  const text = (stored: unknown) => diskEraseLines(<T>(k: string) => (k === ERASE ? (stored as T) : null), 1_699_000_000, false).join('\n');
  assert.match(text(env.rec()), /the tool's end: ended with no exit code, \d+ s after the act$/m);
  // Never seen at all (Core restarted, or the ten minutes ran out): as before.
  assert.match(text({ ...env.rec(), toolEnd: { seen: false } }), /the tool's end: not seen$/m);
  // In the list of the ended erases too.
  env.erase.close(env.rec()!.id as unknown as string);
  assert.match(diskEraseLines((k) => env.state.get(k), 1_699_000_000, false).join('\n'), /the tool's end ended with no exit code;/);
});

// ── C6: what counts as "holds a copy of a library" — one answer for the row, the question and the check ──

/** A made-up disk as a real folder, with the files given (paths under it). */
function disk(name: string, files: string[] = []): string {
  const mount = mnt(name);
  fs.mkdirSync(mount, { recursive: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(mount, f)), { recursive: true });
    fs.writeFileSync(path.join(mount, f), 'x');
  }
  return mount;
}
const OTHER_ID = 'EEEEEEEE-5555-4555-8555-EEEEEEEEEEEE';

test('a disk holds a copy of a library by each of three ways alone: the library\'s folders with files, any file in its CineHarbor folder, or the library move naming it as its old disk', () => {
  assert.equal(libraryCopy(disk('c-lib', ['CineHarbor/Movies/A Film (2020)/film.mkv']), SSD_ID, null), 'library');
  assert.equal(libraryCopy(disk('c-dl', ['CineHarbor/.downloads/x/part.mkv']), SSD_ID, null), 'library');
  // Files in the app's folder that are not under the library's three folders: the row's detection does not see them.
  assert.equal(libraryCopy(disk('c-kids', ['CineHarbor/Kids/A Film/film.mkv']), SSD_ID, null), 'folder');
  assert.equal(libraryCopy(disk('c-top', ['CineHarbor/notes.txt']), SSD_ID, null), 'folder');
  // The old disk of a library move, by its volume id (the case of its letters not counting), with nothing seen on it.
  assert.equal(libraryCopy(disk('c-move'), SSD_ID, SSD_ID.toLowerCase()), 'move');
  assert.equal(libraryCopy(disk('c-move-folders', ['CineHarbor/Movies/.DS_Store']), SSD_ID, SSD_ID), 'move');
  // What is on the disk is said before what the record says.
  assert.equal(libraryCopy(disk('c-both', ['CineHarbor/TV/A Show/Season 1/e.mkv']), SSD_ID, SSD_ID), 'library');
});

test('a disk with none of the three holds no copy: no CineHarbor folder, empty folders, the Mac\'s hidden files, files outside that folder, another disk\'s move', () => {
  assert.equal(libraryCopy(disk('n-bare'), SSD_ID, null), null);
  assert.equal(libraryCopy(disk('n-hidden', ['CineHarbor/Movies/.DS_Store', 'CineHarbor/.keep', '.Spotlight-V100/store']), SSD_ID, null), null);
  fs.mkdirSync(path.join(disk('n-empty'), 'CineHarbor', 'TV', 'A Show', 'Season 1'), { recursive: true });
  assert.equal(libraryCopy(mnt('n-empty'), SSD_ID, null), null);
  assert.equal(libraryCopy(disk('n-photos', ['Photos/2020/a.jpg']), SSD_ID, null), null);
  assert.equal(libraryCopy(disk('n-other'), SSD_ID, OTHER_ID), null);
  // A disk whose id is not known is never the move's old disk by a guess.
  assert.equal(libraryCopy(disk('n-noid'), null, SSD_ID), null);
});

test('a CineHarbor folder that cannot be read is "could not find out", whatever else is known; a thing of that name that is no folder counts as a file', () => {
  // A link that leads to itself cannot be read by anybody (a test may run as the administrator, whom no permission stops).
  const loop = disk('u-loop');
  fs.symlinkSync('CineHarbor', path.join(loop, 'CineHarbor'));
  assert.deepEqual(readCopy(loop), { library: 'unread', folder: 'unread' });
  assert.equal(libraryCopy(loop, SSD_ID, null), 'unknown');
  assert.equal(libraryCopy(loop, SSD_ID, SSD_ID), 'unknown');
  // Unreadable further down, beside the library's folders.
  const deep = disk('u-deep', ['CineHarbor/Movies/.DS_Store']);
  fs.symlinkSync('Other', path.join(deep, 'CineHarbor', 'Other'));
  fs.mkdirSync(path.join(deep, 'CineHarbor', 'Kids'));
  fs.symlinkSync('x', path.join(deep, 'CineHarbor', 'Kids', 'x'));
  // (A link is not followed: it counts as a file, as in the row's detection.)
  assert.equal(libraryCopy(deep, SSD_ID, null), 'folder');
  assert.equal(libraryCopy(disk('u-file', ['CineHarbor']), SSD_ID, null), 'library');
  // A read that says "unread" for either part is never a yes or a no.
  assert.equal(libraryCopy(mnt('n-bare'), SSD_ID, null, () => ({ library: 'none', folder: 'unread' })), 'unknown');
  assert.equal(libraryCopy(mnt('n-bare'), SSD_ID, null, () => ({ library: 'unread', folder: 'files' })), 'unknown');
});

/** A machine with the gate of the copies open, set by hand (the made-up Mac's machines are built with it closed unless a test says so). */
function open() {
  const env = setup();
  env.copies = true;
  env.again();
  return env;
}
const WAYS: [string, (env: Env) => void, string][] = [
  ['the library\'s folders with files', (env) => void env.mac.holds.push('/Volumes/Spare SSD'), 'library'],
  ['files elsewhere in its CineHarbor folder', (env) => void env.mac.folderFiles.push('/Volumes/Spare SSD'), 'folder'],
  ['the library move\'s record naming it as the old disk', (env) => env.state.set('migrate', { phase: 'done', sourceUuid: SSD_ID.toLowerCase(), finishedAt: '2026-11-01T10:00:00.000Z' }), 'move'],
];
async function answerOf(env: Env, more: object = {}): Promise<string | undefined> {
  const view = await ask(env);
  if (!view.token) return view.code;
  try {
    env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2', ...more });
  } catch (err) {
    return (err as { code?: string }).code;
  }
  await settle(() => !running(env));
  return env.rec()?.phase === 'refused' ? env.rec()?.code : env.rec()?.phase;
}

for (const [name, make, by] of WAYS) {
  test(`a disk that holds a copy by ${name} alone: the question shows the tick, the answer must carry it, and with the gate closed it is not asked about at all`, async () => {
    const env = open();
    make(env);
    const show = (await ask(env)).show as unknown as Record<string, unknown>;
    assert.deepEqual([show.holdsCopy, show.copyBy], [true, by]);
    assert.equal(await answerOf(env), 'erase_copy_not_confirmed');
    assert.equal(await answerOf(env, { knowsCopy: 'true' }), 'erase_copy_not_confirmed');
    assert.deepEqual(env.mac.erased, []);
    assert.equal(await answerOf(env, { knowsCopy: true }), 'done');
    assert.equal(env.mac.erased.length, 1);
    const closed = setup();
    make(closed);
    assert.equal((await ask(closed)).code, 'erase_copy_later');
  });
}

test('the gate of the copies is open in the code: a machine and a card built with no hand on their private members offer a copy, with the tick; closed by hand, neither offers anything', async () => {
  assert.equal(ERASE_LIBRARY_COPIES, true);
  // The machine as the server builds it: only the Mac's side is made up, the gate is the code's own.
  const built = (gate?: boolean) => {
    const env = setup();
    const { copies: _harness, ...own } = env.erase as unknown as Record<string, unknown>;
    const erase = new DiskErase(env.state, env.world, () => {});
    Object.assign(erase as never, Object.fromEntries(Object.entries(own).filter(([k]) => ['ask', 'eraseTool', 'now', 'wait', 'isMount', 'exists', 'realpath', 'statDev', 'mark', 'names', 'copyRead', 'openDir'].includes(k))), gate === undefined ? {} : { copies: gate });
    env.erase = erase;
    env.mac.holds.push('/Volumes/Spare SSD');
    return env;
  };
  const openGate = built();
  assert.equal((await ask(openGate)).show!.holdsCopy, true);
  assert.equal(await answerOf(openGate), 'erase_copy_not_confirmed');
  assert.equal(await answerOf(openGate, { knowsCopy: true }), 'done');
  const closed = built(false);
  assert.deepEqual([(await ask(closed)).state, (await ask(closed)).code], ['refused', 'erase_copy_later']);
  assert.deepEqual(closed.mac.erased, []);
  // The card's row, the same way.
  disk('g-lib', ['CineHarbor/Movies/A Film (2020)/film.mkv']);
  assert.deepEqual((await card(['g-lib'], spareAt('g-lib')).rows())[0].erase, { key: SSD_ID });
  const shut = card(['g-lib'], spareAt('g-lib'));
  (shut.d as unknown as { eraseCopies: boolean }).eraseCopies = false;
  assert.deepEqual((await shut.rows())[0].erase, { why: 'erase_copy_later' });
});

test('a disk with none of the three is asked about with no tick, and erased without one', async () => {
  const env = open();
  // The move's record of another disk, and a record that was closed, make no copy of this one.
  env.state.set('migrate', { phase: 'done', sourceUuid: OTHER_ID });
  const show = (await ask(env)).show as unknown as Record<string, unknown>;
  assert.deepEqual([show.holdsCopy, show.copyBy], [false, null]);
  assert.equal(await answerOf(env), 'done');
});

test('a disk whose CineHarbor folder could not be read is not asked about, and one that stops being readable after the question is not erased — tick or no tick', async () => {
  const env = open();
  env.mac.unread.push('/Volumes/Spare SSD');
  const view = await ask(env);
  assert.deepEqual([view.state, view.code], ['refused', 'erase_unknown']);
  // Readable at the question, not at the check.
  for (const before of [(e: Env) => void e.mac.holds.push('/Volumes/Spare SSD'), () => {}]) {
    const later = open();
    before(later);
    const q = await ask(later);
    assert.equal(q.state, 'ready');
    later.mac.unread.push('/Volumes/Spare SSD');
    later.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2', knowsCopy: true });
    await settle(() => !running(later));
    assert.deepEqual([later.rec()?.phase, later.rec()?.code], ['refused', 'erase_unknown']);
    assert.deepEqual(later.mac.erased, []);
  }
});

test('a disk that came to hold a copy after the question — by any of the three ways — is not erased on the answer given before', async () => {
  for (const [name, make] of WAYS) {
    const env = open();
    const q = await ask(env);
    make(env);
    env.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2' });
    await settle(() => !running(env));
    assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_disk_changed'], name);
    assert.deepEqual(env.mac.erased, [], name);
  }
});

test('the proof that the library is elsewhere is asked again in the check for a disk that holds a copy: a library disk gone since the question, or its id no longer on file, and nothing is erased', async () => {
  for (const gone of [(e: Env) => void (e.mac.vols = e.mac.vols.filter((v) => v.uuid !== LIBRARY_ID)), (e: Env) => void (e.w.filed = [])]) {
    const env = open();
    env.mac.holds.push('/Volumes/Spare SSD');
    const q = await ask(env);
    gone(env);
    env.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2', knowsCopy: true });
    await settle(() => !running(env));
    assert.equal(env.rec()?.phase, 'refused');
    assert.match(String(env.rec()?.code), /^erase_library_(not_seen|id_missing)$/);
    assert.deepEqual(env.mac.erased, []);
  }
});

test('the row answers by the same three ways: offered with the gate open, "from the next version" with it closed, and no erase when the folder could not be read', async () => {
  const cases: [string, string[], { sourceUuid?: string } | null][] = [
    ['r-lib', ['CineHarbor/Movies/A Film (2020)/film.mkv'], null],
    ['r-folder', ['CineHarbor/Kids/film.mkv'], null],
    ['r-move', [], { sourceUuid: SSD_ID }],
  ];
  for (const [name, files, mig] of cases) {
    disk(name, files);
    for (const gate of [false, true]) {
      const c = card([name], spareAt(name));
      if (mig) c.env.state.set('migrate', { phase: 'done', ...mig });
      (c.d as unknown as { eraseCopies: boolean }).eraseCopies = gate;
      assert.deepEqual((await c.rows())[0].erase, gate ? { key: SSD_ID } : { why: 'erase_copy_later' }, `${name}, gate ${gate}`);
    }
  }
  // None of the three: offered whatever the gate.
  disk('r-none', ['Photos/a.jpg']);
  assert.deepEqual((await card(['r-none'], spareAt('r-none')).rows())[0].erase, { key: SSD_ID });
  // Could not be read: no erase, with the words for "could not find out" — also with the gate open.
  for (const gate of [false, true]) {
    const c = card(['r-none'], spareAt('r-none'));
    Object.assign(c.d as never, { eraseCopies: gate, copyRead: () => ({ library: 'none', folder: 'unread' }) });
    assert.deepEqual((await c.rows())[0].erase, { why: 'erase_unknown' });
  }
});

// ── Pass 2 (C7.3): the old disk of a move, once it was erased, is an ordinary disk ──

test('the old disk of a library move asks for no tick once the stored record says it was erased — also when the Mac kept its id over the erase; an erase whose end is not known changes nothing', async () => {
  const mig = { phase: 'done', sourceUuid: SSD_ID };
  const stored = (more: Record<string, unknown>) => {
    const all: Record<string, unknown> = { migrate: mig, ...more };
    return { get: <T>(k: string) => (all[k] ?? null) as T | null };
  };
  const rec = (phase: string) => ({ id: 'r', phase, target: { uuid: SSD_ID.toLowerCase() } });
  assert.equal(moveSourceOf(stored({})), SSD_ID);
  assert.equal(moveSourceOf(stored({ [ERASE]: rec('done') })), null);
  assert.equal(moveSourceOf(stored({ [ERASE_LOG]: [rec('refused'), rec('done')] })), null);
  // Not known, failed, refused, still running, or a note that stands: it is still the move's old disk.
  for (const phase of ['unknown', 'failed', 'refused', 'erasing', 'looking']) assert.equal(moveSourceOf(stored({ [ERASE]: rec(phase) })), SSD_ID, phase);
  assert.equal(moveSourceOf(stored({ [ERASE_PENDING]: [{ uuid: SSD_ID }] })), SSD_ID);
  assert.equal(moveSourceOf({ get: () => null }), null);

  // The machine: erased once with the tick; the Mac keeps the volume's id; the second erase of the empty disk asks for none.
  const env = open();
  env.state.set('migrate', mig);
  env.mac.tool = async (argv) => (env.mac.eraseNow(argv, SSD_ID), { code: 0, said: 'Finished erase' });
  assert.equal(await answerOf(env, { knowsCopy: true }), 'done');
  const show = (await ask(env)).show as unknown as Record<string, unknown>;
  assert.deepEqual([show.name, show.holdsCopy, show.copyBy], ['Library 2', false, null]);
  // The row agrees, gate closed or open: the erase is offered.
  disk('p2-erased');
  for (const gate of [false, true]) {
    const c = card(['p2-erased'], spareAt('p2-erased'));
    c.env.state.set('migrate', mig);
    c.env.state.set(ERASE_LOG, [rec('done')]);
    (c.d as unknown as { eraseCopies: boolean }).eraseCopies = gate;
    assert.deepEqual((await c.rows())[0].erase, { key: SSD_ID }, `gate ${gate}`);
  }
});

// ── The last pass, after the third check (L1, L2, L4) ──

test('with no library named in the settings, a disk that holds a library\'s files is not asked about and not erased: nothing could prove it is not the library itself', async () => {
  const bare = (env: Env) => {
    // No library at all in the settings, no id on file, and no engine, container or Plex folder that names a disk.
    Object.assign(env.w, { libraryRoot: null, libraryDisks: [], filed: [], rootFolders: [], plexFolders: [] });
    env.w.compose!.binds = [];
    env.mac.dockerMounts = [];
  };
  for (const [name, make, by] of WAYS) {
    const env = open();
    bare(env);
    make(env);
    const view = await ask(env);
    // The move's old disk with nothing seen on it is no library by what is on it: asked about, with its tick.
    assert.deepEqual([view.state, view.code], by === 'move' ? ['ready', undefined] : ['refused', 'erase_unknown'], name);
    // The settings losing the library between the question and the check.
    const later = open();
    make(later);
    const q = await ask(later);
    assert.equal(q.state, 'ready', name);
    bare(later);
    later.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2', knowsCopy: true });
    await settle(() => !running(later));
    if (by !== 'move') assert.deepEqual([later.rec()?.phase, later.rec()?.code, later.mac.erased], ['refused', 'erase_unknown', []], name);
  }
  // A disk with nothing of a library on it is erased on an install that has no library yet.
  const empty = open();
  bare(empty);
  assert.equal(await answerOf(empty), 'done');
});

const ssdEntries = [
  whole('disk6', parts(efi('disk6s1'), `<dict>${str('Content', 'Apple_APFS')}${str('DeviceIdentifier', 'disk6s2')}${str('DiskUUID', 'D-SSD')}${n('Size', 1000000000000)}</dict>`), 1000204886016),
  container('disk7', 'disk6s2', volume('disk7s1', 'Spare SSD', SSD_ID, { content: '41504653-0000-11AA-AA11-00306543ECAC', size: 1e12 })),
];

test('the volume at the library\'s path must bear the id on file by the Mac\'s answer about that path: another volume there, while the list still shows the library in its place, and nothing is erased', async () => {
  for (const when of ['at the question', 'at the check']) {
    const env = setup();
    const q = when === 'at the check' ? await ask(env) : null;
    // The Mac's list (a moment old) still has the library's id at its path; asked about the path itself, the Mac names another volume.
    env.mac.entries = [...MAC, libraryEntry({}), oldEntry(), ...ssdEntries];
    env.mac.vol(LIBRARY_ID)!.uuid = OTHER_ID;
    if (!q) {
      const view = await ask(env);
      assert.deepEqual([view.state, view.code], ['refused', 'erase_library_not_seen'], when);
    } else {
      env.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2' });
      await settle(() => !running(env));
      assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_library_not_seen'], when);
    }
    assert.deepEqual(env.mac.erased, [], when);
  }
});

test('the id on file must be listed at the library\'s own path: listed once, on another disk at another place, while the path answers with that id, and nothing is erased', async () => {
  for (const when of ['at the question', 'at the check']) {
    const env = setup();
    const q = when === 'at the check' ? await ask(env) : null;
    // The list: another volume on the disk at the library's path, and the library's id on a second disk at "<name> 1".
    env.mac.entries = [...MAC, libraryEntry({ uuid: OTHER_ID }), whole('disk5', parts(efi('disk5s1'), volume('disk5s2', 'Library Disk', LIBRARY_ID, { mount: '/Volumes/Library Disk 1', part: 'D-OLD' }))), ...ssdEntries];
    if (!q) {
      const view = await ask(env);
      assert.deepEqual([view.state, view.code], ['refused', 'erase_library_not_seen'], when);
    } else {
      env.erase.start({ token: q.token, typed: 'Spare SSD', name: 'Library 2' });
      await settle(() => !running(env));
      assert.deepEqual([env.rec()?.phase, env.rec()?.code], ['refused', 'erase_library_not_seen'], when);
    }
    assert.deepEqual(env.mac.erased, [], when);
  }
});

test('a disk named like the name a library disk\'s own volume bears: the row offers the rename, the rename works, and Add refuses it for its name — all three by the Mac\'s list', async () => {
  disk('Named');
  // The library's volume is named "Films Disk" (its path and the settings say "Library Disk"); so is the spare disk's volume.
  const listed = spareAt('Named', 'Films Disk').map((v) => (v.uuid === LIBRARY_ID ? { ...v, name: 'Films Disk' } : v));
  const c = card(['Named'], listed);
  const renamed: string[] = [];
  Object.assign(c.d as never, { volumeInfo: async () => ({ uuid: SSD_ID, name: 'Films Disk' }), renameVolume: async (_m: string, to: string) => void renamed.push(to) });
  const rows = (await c.rows()) as unknown as { reason: string; sameNameAs: string; renameTo: string | null; erase: unknown }[];
  assert.deepEqual([rows[0].reason, rows[0].sameNameAs, rows[0].erase], ['disk_same_name', 'Films Disk', null]);
  assert.ok(rows[0].renameTo);
  await assert.rejects(() => c.d.add(mnt('Named')), /disk_same_name: Films Disk/);
  assert.deepEqual(await c.d.renameTwin(mnt('Named'), rows[0].renameTo!), { to: rows[0].renameTo });
  assert.deepEqual(renamed, [rows[0].renameTo]);
});
