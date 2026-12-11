// The disk erase's machine: one record, one run, the intent written before the act, and after a restart of Core
// only a look. The Mac here is made up (erasemac.ts); its tool that erases is a fake that writes down every call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ask, during, eraseIt, mountOld, onlyReads, settle, setup, ERASE_LOG, ERASE_PENDING, LIBRARY_ID, NEW_ID, OLD_MOUNTED_ID, SSD_ID } from './erasemac.ts';

type Env = ReturnType<typeof setup>;
type Rec = { phase: string; code?: string; argv?: string[]; toolEnd?: { seen: boolean; code?: number | null }; census?: { id: string; name: string | null }[]; notes: string[]; id: string; lookAt?: number; actAt?: number; endedAt?: number; format?: string; unchanged?: boolean };
const rec = (env: Env) => env.rec() as unknown as Rec | null;
const notes = (env: Env) => env.state.get<{ uuid: string }[]>(ERASE_PENDING) ?? [];
const never = () => new Promise<never>(() => {});
const SRC = new URL('../src/', import.meta.url);

/** The owner's answer given, the run left hanging in the phase asked for (as a restart of Core would find it). */
async function hungIn(phase: 'checking' | 'erasing' | 'looking', env = setup()): Promise<Env> {
  const view = await ask(env);
  if (phase === 'checking') (env.erase as unknown as { ask: unknown }).ask = never;
  env.mac.tool = phase === 'erasing' ? never : async () => ({ code: 0, said: '' });
  env.mac.hang = true;
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase === phase, 50);
  assert.equal(rec(env)?.phase, phase);
  return env;
}
/** A restart of Core: a new machine over the same stored state, with a tool that fails the test if it is ever asked to erase. */
async function restart(env: Env): Promise<void> {
  env.mac.hang = false;
  env.mac.erased.length = 0;
  env.mac.asked.length = 0;
  env.mac.tool = () => {
    throw new Error('the erase tool was called after a restart');
  };
  env.again();
  await env.erase.resume();
}

test('the request answers at once, the record saved as checking, before the Mac is asked anything', async () => {
  const env = setup();
  const view = await ask(env);
  env.mac.asked.length = 0;
  const r = env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  assert.equal(r.ok, true);
  assert.equal(rec(env)?.phase, 'checking');
  assert.equal(rec(env)?.id, r.id);
  assert.deepEqual(env.mac.asked, []);
  await settle(() => rec(env)?.phase === 'done');
});

test('the record says erasing with the very arguments, and the note is on file, before the tool is called', async () => {
  const env = setup();
  let at: { phase?: string; argv?: string[]; notes: number; actAt?: number } | null = null;
  env.mac.tool = async (argv) => {
    at = { phase: rec(env)?.phase, argv: rec(env)?.argv, notes: notes(env).length, actAt: rec(env)?.actAt };
    env.mac.eraseNow(argv);
    return { code: 0, said: '' };
  };
  await eraseIt(env);
  assert.deepEqual(at, { phase: 'erasing', argv: ['eraseVolume', 'APFS', 'Library 2', SSD_ID], notes: 1, actAt: 1_700_000_000_000 });
  assert.equal(rec(env)?.phase, 'done');
  assert.deepEqual(notes(env), [], 'the note stays after the erase was seen done');
});

test('the one command: the format, the name and the id are one argument each, in that order, and no argument is ever "force"', async () => {
  const env = setup();
  await eraseIt(env, { name: 'Films and Shows 2' });
  assert.deepEqual(env.mac.erased, [['eraseVolume', 'APFS', 'Films and Shows 2', SSD_ID]]);
  const hdd = setup();
  const id = mountOld(hdd);
  await eraseIt(hdd, { key: id, name: 'Library 2', kind: 'hdd' });
  assert.deepEqual(hdd.mac.erased, [['eraseVolume', 'Journaled HFS+', 'Library 2', OLD_MOUNTED_ID]]);
  assert.equal(rec(hdd)?.phase, 'done');
  assert.ok(![...env.mac.erased, ...hdd.mac.erased].flat().some((a) => /force/i.test(a)));
});

test('a second request while a disk is being checked, erased or looked at is refused, whichever device asks', async () => {
  for (const phase of ['checking', 'erasing', 'looking'] as const) {
    const env = setup();
    const second = await ask(env);
    await hungIn(phase, env);
    assert.throws(() => env.erase.start({ token: second.token, typed: 'Spare SSD', name: 'Library 3' }), /erase_running/, phase);
    assert.equal(env.mac.erased.length, phase === 'checking' ? 0 : 1);
  }
});

test('a restart of Core in EVERY state of the machine asks the Mac for nothing that deletes', async () => {
  for (const phase of ['checking', 'erasing', 'looking'] as const) {
    const env = await hungIn(phase);
    await restart(env);
    assert.deepEqual(env.mac.erased, [], phase);
    assert.ok(onlyReads(env.mac.asked), `${phase}: ${env.mac.asked.join(' | ')}`);
  }
  // The ended states, and no record at all: nothing is asked, nothing changes.
  for (const end of ['done', 'failed', 'unknown', 'refused', null]) {
    const env = setup();
    if (end) env.state.set('disks.erase', { id: 'x', phase: end, mode: 'ready', target: { uuid: SSD_ID, name: 'Spare SSD', size: 1, mount: '/Volumes/Spare SSD' }, newName: 'Library 2', format: 'APFS', startedAt: 1, notes: [], times: {} });
    const before = JSON.stringify(env.rec());
    await restart(env);
    assert.deepEqual(env.mac.erased, [], String(end));
    assert.deepEqual(env.mac.asked, [], String(end));
    assert.equal(JSON.stringify(env.rec()), before);
  }
});

test('a check cut off by a restart is not carried on: refused, nothing erased, also when the same tool would now succeed', async () => {
  const env = await hungIn('checking');
  env.mac.hang = false;
  env.mac.tool = null;
  env.again();
  await env.erase.resume();
  assert.equal(rec(env)?.phase, 'refused');
  assert.equal(rec(env)?.code, 'erase_interrupted');
  assert.deepEqual(env.mac.erased, []);
  assert.deepEqual(notes(env), []);
});

test('a restart while the Mac was asked to erase, the old volume listed as it was: Core looks, never says "not erased", and after its 30 minutes does not know', async () => {
  for (const mounted of [true, false]) {
    const env = await hungIn('erasing');
    if (!mounted) env.mac.vol(SSD_ID)!.mount = null;
    const seen: string[] = [];
    const arm = during(env, 'diskutil list -plist', () => void seen.push(rec(env)!.phase));
    arm();
    await restart(env);
    assert.equal(rec(env)?.phase, 'unknown');
    assert.ok(seen.every((p) => p === 'looking'), 'the record was not looking while Core looked');
    assert.deepEqual(rec(env)?.toolEnd, { seen: false });
    assert.equal(rec(env)!.endedAt! - rec(env)!.actAt! >= 30 * 60_000, true, 'it gave up before its 30 minutes');
    assert.equal(notes(env).length, 1, 'the note must outlive a record that ended not known');
    const view = (await env.erase.status()).job as { sentence: string };
    assert.equal(view.sentence, mounted ? 'unknownUnchanged' : 'unknown');
  }
});

test('a restart while the Mac was asked to erase: the new volume there is done; neither volume, or a silent Mac, is not known', async () => {
  const done = await hungIn('erasing');
  done.mac.eraseNow(['eraseVolume', 'APFS', 'Library 2', SSD_ID]);
  await restart(done);
  assert.equal(rec(done)?.phase, 'done');
  assert.deepEqual(notes(done), []);

  const neither = await hungIn('erasing');
  neither.mac.vols = neither.mac.vols.filter((v) => v.uuid !== SSD_ID);
  await restart(neither);
  assert.equal(rec(neither)?.phase, 'unknown');

  const silent = await hungIn('erasing');
  silent.mac.dead.push('diskutil');
  await restart(silent);
  assert.equal(rec(silent)?.phase, 'unknown');
  assert.equal(notes(silent).length, 1);
});

test('a restart long after the act still looks once before it says it does not know', async () => {
  const env = await hungIn('erasing');
  env.mac.t += 5 * 3600_000;
  env.mac.eraseNow(['eraseVolume', 'APFS', 'Library 2', SSD_ID]);
  await restart(env);
  assert.equal(rec(env)?.phase, 'done');
});

test('a restart while Core was looking goes on looking, the 30 minutes counted from the stored time; an end of the tool written down before the restart still counts', async () => {
  const env = await hungIn('looking');
  const lookAt = rec(env)!.lookAt!;
  assert.deepEqual(rec(env)?.toolEnd?.seen, true);
  await restart(env);
  assert.equal(rec(env)?.phase, 'unknown');
  assert.equal(rec(env)?.lookAt, lookAt);
  assert.equal(rec(env)?.toolEnd?.seen, true);
});

test('"the Mac did not erase it" is said only when this process saw the tool end with an error and the old volume is as it was, mounted where it was', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 1, said: 'Error: -69888: Couldn\'t unmount disk' });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'failed');
  assert.deepEqual(notes(env), [], 'the note stays although the Mac said it gave up');
  assert.equal(((await env.erase.status()).job as { sentence: string }).sentence, 'failedInUse');

  // The same error seen, and the old volume no longer mounted where it was: not "nothing was changed".
  const moved = setup();
  moved.mac.tool = async () => ((moved.mac.vol(SSD_ID)!.mount = null), { code: 1, said: 'Error' });
  await eraseIt(moved);
  assert.equal(rec(moved)?.phase, 'unknown');
});

test('the tool ending without an error while the old volume is still there is never "not erased": looking, then not known', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: 'Finished' });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'unknown');
  assert.equal(rec(env)?.unchanged, true);
  assert.equal(notes(env).length, 1);
});

test('a tool that never ends: Core looks after 10 minutes, leaves the tool alone, and ends not known; an error seen 12 minutes after the start is used at the next look', async () => {
  const env = setup();
  env.mac.tool = never;
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'unknown');
  assert.deepEqual(rec(env)?.toolEnd, { seen: false });
  assert.equal(rec(env)!.lookAt! - rec(env)!.actAt!, 10 * 60_000);

  const late = setup();
  let end: (r: { code: number; said: string }) => void = () => {};
  late.mac.tool = () => new Promise((r) => (end = r));
  const arm = during(late, 'diskutil list -plist', () => void (rec(late)?.phase === 'looking' && late.mac.t - rec(late)!.actAt! >= 12 * 60_000 && end({ code: 1, said: 'Error: not permitted' })));
  arm();
  await eraseIt(late);
  assert.equal(rec(late)?.phase, 'failed');
  assert.equal(((await late.erase.status()).job as { sentence: string }).sentence, 'failedNotAllowed');
  // The wait for the tool has no way to stop it: nothing in the act signals a process or sets it a limit.
  const src = fs.readFileSync(new URL('system/diskerase.ts', SRC), 'utf8');
  const act = src.slice(src.indexOf('  private act('), src.indexOf('  // ── B13'));
  assert.ok(act.length > 500 && !/kill|timeout|signal/i.test(act));
  const tool = src.slice(src.indexOf('  private eraseTool ='), src.indexOf('  private now ='));
  assert.ok(tool.length > 100 && !/kill|timeout|signal/i.test(tool));
});

test('while the note stands the disk is not added, renamed or erased again — by its id, by its real disk, by its new name; the Mac restarting frees it', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: '' });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'unknown');
  assert.equal(await env.erase.pendingAt('/Volumes/Spare SSD'), true);
  assert.equal(await env.erase.pendingAt('/Volumes/Library Disk'), false);
  // Another volume on that real disk, under another id and name (the Mac did erase it after all, under a name of its own).
  Object.assign(env.mac.vol(SSD_ID)!, { uuid: NEW_ID, name: 'Untitled', mount: '/Volumes/Untitled' });
  assert.equal(await env.erase.pendingAt('/Volumes/Untitled'), true);
  // A second erase of it: the question itself refuses.
  assert.equal((await ask(env, NEW_ID)).code, 'erase_pending');
  // The Mac's list not read: a doubt refuses.
  env.mac.dead.push('diskutil list');
  assert.equal(await env.erase.pendingAt('/Volumes/Untitled'), true);
  env.mac.dead.length = 0;
  // The Mac's start time the same, or not read: the note stands.
  env.mac.boot = null;
  assert.equal(await env.erase.pendingAt('/Volumes/Untitled'), true);
  env.mac.boot = 1_699_000_000;
  assert.equal(await env.erase.pendingAt('/Volumes/Untitled'), true);
  // The Mac itself restarted after the note was written: whatever it was doing to the disk, it does no more.
  env.mac.boot = Math.round(env.mac.t / 1000) + 60;
  assert.equal(await env.erase.pendingAt('/Volumes/Untitled'), false);
  assert.deepEqual(notes(env), []);
  assert.equal((await ask(env, NEW_ID)).state, 'ready');
});

test('an answer to the question of a disk whose erase is pending is refused at the tap too', async () => {
  const env = setup();
  const view = await ask(env);
  env.state.set(ERASE_PENDING, [{ id: 'x', uuid: 'ABABABAB-1111-4111-8111-ABABABABABAB', partUuid: null, whole: 'disk6', wholeSize: 1, model: null, name: 'Other', size: 1, newName: 'Library 9', boot: 1, at: env.mac.t }]);
  assert.throws(() => env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' }), /erase_pending/);
  assert.equal(env.rec(), null);
});

test('a check that throws anywhere ends as a refusal: nothing erased, no note', async () => {
  const env = setup();
  const view = await ask(env);
  (env.erase as unknown as { mark: unknown }).mark = () => {
    throw new Error('the disk went away under the read');
  };
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase !== 'checking');
  assert.equal(rec(env)?.phase, 'refused');
  assert.equal(rec(env)?.code, 'erase_unknown');
  assert.deepEqual(env.mac.erased, []);
  assert.deepEqual(notes(env), []);
});

test('a check that outlasts its 4 minutes refuses: the Mac was too slow, nothing erased', async () => {
  const env = setup();
  const arm = during(env, 'diskutil listFilesystems', () => void (env.mac.t += 5 * 60_000));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase !== 'checking');
  assert.equal(rec(env)?.code, 'erase_mac_silent');
  assert.deepEqual(env.mac.erased, []);
});

test('a new erase puts the ended record into the log of the last ten, without the Mac\'s words; closing the card does the same', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 1, said: 'Error: disk in use' });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'failed');
  env.mac.tool = null;
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'done');
  const log = env.state.get<{ phase: string; said?: string }[]>(ERASE_LOG)!;
  assert.deepEqual(log.map((r) => [r.phase, r.said]), [['failed', undefined]]);
  env.erase.close(rec(env)!.id);
  assert.equal(env.rec(), null);
  assert.equal(env.state.get<unknown[]>(ERASE_LOG)!.length, 2);
});

test('the card\'s close does nothing to a record that is still running', async () => {
  const env = await hungIn('erasing');
  env.erase.close(rec(env)!.id);
  assert.equal(rec(env)?.phase, 'erasing');
});

// ── The format by the kind of disk (B10) ──

test('only the Mac\'s plain "solid state: yes" makes an SSD: said false, or not said, the owner is asked, and his answer decides the format', async () => {
  for (const solid of [false, undefined]) {
    const env = setup();
    const id = mountOld(env);
    if (solid === false) env.mac.wholes.disk5.SolidState = false;
    const view = await ask(env, id);
    assert.equal(view.show!.kind, null);
    assert.equal(view.show!.kindLikely, 'hdd');
    assert.deepEqual(view.show!.formats, { ssd: { format: 'APFS', reason: 'ssd' }, hdd: { format: 'Journaled HFS+', reason: 'hdd' } });
    // No answer to the question about the kind: nothing begins.
    assert.throws(() => env.erase.start({ token: view.token, typed: 'Library Disk old', name: 'Library 2' }), /erase_question_old/);
    assert.equal(env.rec(), null);
  }
  const ssd = setup();
  await eraseIt(ssd, { kind: 'hdd' });
  assert.equal(ssd.mac.erased[0][1], 'APFS', 'a kind sent by the page counted although the Mac said SSD');
});

test('the Mac must list the format at that moment, letter for letter; a list that is not answered refuses', async () => {
  const hdd = setup();
  const id = mountOld(hdd);
  hdd.mac.formats = ['APFS', 'JHFS+', 'Journaled HFS'];
  const view = await ask(hdd, id);
  assert.deepEqual((view.show!.formats as unknown as { hdd: unknown }).hdd, { why: 'erase_format_missing', data: { format: 'Journaled HFS+' } });
  hdd.erase.start({ token: view.token, typed: 'Library Disk old', name: 'Library 2', kind: 'hdd' });
  await settle(() => rec(hdd)?.phase !== 'checking');
  assert.equal(rec(hdd)?.code, 'erase_format_missing');
  assert.deepEqual(hdd.mac.erased, []);
  // The SSD needs APFS only: the same list of formats does not stop it.
  const ssd = setup();
  ssd.mac.formats = ['APFS'];
  await eraseIt(ssd);
  assert.equal(rec(ssd)?.phase, 'done');
  const silent = setup();
  silent.mac.dead.push('diskutil listFilesystems');
  assert.equal((await ask(silent)).code, 'erase_mac_silent');
});

test('a disk that is APFS now and would have to get the hard disk\'s format is refused at the tap, the tool never called; an SSD on an old kind of map gets the hard disk\'s format', async () => {
  const env = setup();
  delete env.mac.wholes.disk6.SolidState;
  const view = await ask(env);
  assert.deepEqual((view.show!.formats as unknown as { hdd: unknown }).hdd, { why: 'erase_shape_apfs' });
  assert.throws(() => env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2', kind: 'hdd' }), /erase_shape_apfs/);
  assert.deepEqual(env.mac.erased, []);
  const old = setup();
  const id = mountOld(old);
  old.mac.wholes.disk5.Content = 'FDisk_partition_scheme';
  const v = await ask(old, id);
  assert.deepEqual((v.show!.formats as unknown as { ssd: unknown }).ssd, { format: 'Journaled HFS+', reason: 'oldMap' });
  await eraseIt(old, { key: id, kind: 'ssd' });
  assert.equal(old.mac.erased[0][1], 'Journaled HFS+');
});

// ── The check right before the act (B12) ──

test('a disk that dropped off and came back under another device number between the question and the answer is erased by its id', async () => {
  const env = setup();
  const view = await ask(env);
  Object.assign(env.mac.vol(SSD_ID)!, { device: 'disk9s1', dev: 77 });
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => !['checking', 'erasing', 'looking'].includes(rec(env)!.phase));
  assert.deepEqual(env.mac.erased, [['eraseVolume', 'APFS', 'Library 2', SSD_ID]]);
  assert.equal(rec(env)?.phase, 'done');
});

test('between the check\'s two reads nothing may differ: a disk that comes back under another device number then is not erased', async () => {
  const env = setup();
  const arm = during(env, 'diskutil listFilesystems', () => void Object.assign(env.mac.vol(SSD_ID)!, { device: 'disk9s1', dev: 77 }));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase !== 'checking');
  assert.equal(rec(env)?.code, 'erase_disk_changed');
  assert.deepEqual(env.mac.erased, []);
});

test('two disks swapped at any moment: the tool is called with the id the owner was asked about, or not at all — never a device, a mount or another id', async () => {
  for (const when of ['before the check', 'between its reads', 'during its last answer']) {
    const env = setup();
    const other = mountOld(env);
    // The two disks take each other's device number and mount, as two disks that drop off together can.
    const swap = () => {
      const a = env.mac.vol(SSD_ID)!;
      const b = env.mac.vol(other)!;
      [a.dev, b.dev] = [b.dev, a.dev];
      [a.mount, b.mount] = [b.mount, a.mount];
    };
    const arm = during(env, when === 'between its reads' ? 'diskutil listFilesystems' : `diskutil info -plist ${SSD_ID}`, (nth) => void ((when === 'between its reads' || nth === 2) && swap()));
    const view = await ask(env);
    if (when === 'before the check') swap();
    else arm();
    env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
    await settle(() => rec(env)?.phase !== 'checking');
    for (const argv of env.mac.erased) {
      assert.equal(argv[3], SSD_ID, when);
      assert.equal(argv.length, 4);
    }
    assert.ok(!env.mac.erased.flat().some((a) => a === other || /^\/|^disk\d/.test(a)), when);
  }
});

test('the Mac silent at the last re-read, or a name taken just before it: nothing erased', async () => {
  const silent = setup();
  const arm = during(silent, 'diskutil listFilesystems', () => void silent.mac.dead.push('diskutil list -plist'));
  const view = await ask(silent);
  arm();
  silent.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(silent)?.phase !== 'checking');
  assert.equal(rec(silent)?.code, 'erase_unknown');
  assert.deepEqual(silent.mac.erased, []);

  const taken = setup();
  // The name is free at the check's first read of the names, and taken when the Mac is read for the last time.
  const arm2 = during(taken, 'df -kP', (nth) => void (nth === 2 && taken.mac.dirs['/Volumes']!.push('Library 2')));
  const v2 = await ask(taken);
  arm2();
  taken.erase.start({ token: v2.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(taken)?.phase !== 'checking');
  assert.equal(rec(taken)?.code, 'erase_name_taken');
  assert.deepEqual(taken.mac.erased, []);
});

test('the census is taken from the last list before the act: a volume that appeared during the check is in it', async () => {
  const env = setup();
  const arm = during(env, 'diskutil listFilesystems', () => mountOld(env) && void (env.mac.tool = null));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase !== 'checking');
  assert.ok(rec(env)?.census?.some((c) => c.id === OLD_MOUNTED_ID && c.name === 'Library Disk old'));
  assert.ok(rec(env)?.census?.some((c) => c.id === LIBRARY_ID));
});

// ── The handles on the library's disks (B14): a help, never a proof ──

test('a handle is opened on every library folder after its disk is seen mounted and before the Mac is first asked, and closed when the tool is seen to end', async () => {
  const env = setup();
  const view = await ask(env);
  env.mac.asked.length = 0;
  let openedAtFirstAsk: string[] | null = null;
  const arm = during(env, '', () => void (openedAtFirstAsk ??= [...env.mac.opened]));
  arm();
  let closedAtTool: string[] = [];
  let closedAfterTool: string[] | null = null;
  env.mac.tool = async (argv) => {
    closedAtTool = [...env.mac.closed];
    env.mac.eraseNow(argv);
    setImmediate(() => (closedAfterTool ??= [...env.mac.closed]));
    return { code: 0, said: '' };
  };
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase === 'done');
  assert.deepEqual(openedAtFirstAsk, ['/Volumes/Library Disk/CineHarbor']);
  assert.deepEqual(closedAtTool, []);
  assert.deepEqual(env.mac.closed, ['/Volumes/Library Disk/CineHarbor']);
});

test('the handles are closed at a refusal, at a throw, when the end is not known, and nothing is opened in the place of a disk that is away', async () => {
  const refused = setup();
  const v = await ask(refused);
  refused.w.torrents = null;
  refused.erase.start({ token: v.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(refused)?.phase !== 'checking');
  assert.deepEqual([refused.mac.opened.length, refused.mac.closed.length], [1, 1]);

  const unknown = setup();
  unknown.mac.tool = never;
  await eraseIt(unknown);
  assert.equal(rec(unknown)?.phase, 'unknown');
  assert.deepEqual([unknown.mac.opened.length, unknown.mac.closed.length], [1, 1]);

  const away = setup();
  const va = await ask(away);
  away.mac.vol(LIBRARY_ID)!.mount = null;
  away.erase.start({ token: va.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(away)?.phase !== 'checking');
  assert.equal(rec(away)?.code, 'erase_library_not_seen');
  assert.deepEqual(away.mac.opened, []);
});

test('a handle whose disk is no longer the one it was opened on is closed at the next look; one that cannot be opened changes no verdict', async () => {
  const env = setup();
  env.mac.tool = never;
  const arm = during(env, 'diskutil list -plist', () => void (rec(env)?.phase === 'looking' && (env.mac.vol(LIBRARY_ID)!.dev = 43)));
  const view = await ask(env);
  arm();
  let closedWhileLooking = 0;
  const arm2 = during(env, 'df -kP', () => void (rec(env)?.phase === 'looking' && (closedWhileLooking = Math.max(closedWhileLooking, env.mac.closed.length))));
  arm2();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(env)?.phase === 'unknown');
  assert.equal(closedWhileLooking, 1, 'the handle was kept on a mount that changed');
  assert.ok(rec(env)!.notes.some((n) => /1 closed early/.test(n)));

  const fails = setup();
  fails.mac.openFails = true;
  await eraseIt(fails);
  assert.equal(rec(fails)?.phase, 'done');
  assert.ok(rec(fails)!.notes.some((n) => /1 could not be opened/.test(n)));
});

test('after a restart the handles are opened before the Mac is read', async () => {
  const env = await hungIn('erasing');
  env.mac.hang = false;
  env.mac.opened.length = 0;
  env.mac.asked.length = 0;
  env.again();
  let opened: number | null = null;
  const arm = during(env, '', () => void (opened ??= env.mac.opened.length));
  arm();
  await env.erase.resume();
  assert.equal(opened, 1);
});

// ── The sources: the one command, in the one place ──

const files = (dir: URL): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(new URL(`${e.name}/`, dir)) : e.name.endsWith('.ts') ? [path.join(dir.pathname, e.name)] : []));

test('the command that erases is written in exactly one function of Core, and no other way of erasing a disk is written anywhere', () => {
  const all = files(SRC);
  assert.ok(all.length > 100);
  for (const f of all) {
    const src = fs.readFileSync(f, 'utf8');
    for (const word of ['eraseDisk', 'partitionDisk', 'zeroDisk', 'secureErase', 'reformat', 'deleteContainer', 'unmountDisk']) assert.ok(!src.includes(word), `${word} in ${f}`);
    if (!f.endsWith('system/diskerase.ts')) assert.ok(!src.includes('eraseVolume'), `the erase command in ${f}`);
  }
  const src = fs.readFileSync(new URL('system/diskerase.ts', SRC), 'utf8');
  const act = src.slice(src.indexOf('  private act('), src.indexOf('  // ── B13'));
  assert.equal(src.split('eraseVolume').length - 1, 1, 'the command is written more than once');
  assert.ok(act.includes("['eraseVolume', rec.format, rec.newName, seen.uuid]"), 'the command is not built in the act, from the format, the name and the id');
  assert.equal(src.split('this.eraseTool(').length - 1, 1, 'the tool is called from more than one place');
  assert.ok(act.includes('this.eraseTool(argv)'));
  // Core unmounts nothing for an erase, and never forces.
  assert.ok(!/unmount|'force'|"force"/i.test(src));
  // The member that asks the Mac's questions lets only the reading verbs of its disk tool through.
  assert.ok(src.includes("cmd === 'diskutil' && !['info', 'list', 'listFilesystems', 'apfs'].includes(args[0])"));
});

test('an answer to a question that was asked in another mode (everything was stopped since) is too old: nothing begins, and the next question is read anew', async () => {
  const env = setup();
  const view = await ask(env);
  // Since the question: "Stop everything", all the way to stopped.
  env.w.holds = ['stop_everything'];
  env.state.set('quiet.all', { phase: 'stopped' });
  assert.throws(() => env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' }), (err: Error & { data?: unknown }) => err.message === 'erase_question_old' && err.data === undefined);
  assert.equal(env.rec(), null);
  assert.deepEqual(env.mac.erased, []);
});

test('an erase that ends as done asks macOS at once not to index the new volume, by the mount the record has, after the record is saved; no other end does', async () => {
  const env = setup();
  const marked: { mount: string; phase?: string }[] = [];
  Object.assign(env.erase as never, { noIndex: (mount: string) => void marked.push({ mount, phase: rec(env)?.phase }) });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'done');
  assert.deepEqual(marked, [{ mount: '/Volumes/Library 2', phase: 'done' }]);
  // An erase the Mac refused to do leaves the disk as it was: nothing is written to it.
  const failed = setup();
  const none: string[] = [];
  Object.assign(failed.erase as never, { noIndex: (mount: string) => void none.push(mount) });
  failed.mac.tool = async () => ({ code: 1, said: 'could not unmount' });
  const view = await ask(failed);
  failed.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => rec(failed)?.phase === 'failed');
  assert.equal(rec(failed)?.phase, 'failed');
  assert.deepEqual(none, []);
});

test('a marker that cannot be left is not an error of the erase: the record stays done', async () => {
  const env = setup();
  Object.assign(env.erase as never, {
    noIndex: () => {
      throw new Error('EROFS');
    },
  });
  await eraseIt(env);
  assert.equal(rec(env)?.phase, 'done');
  assert.equal(rec(env)?.code, undefined);
});
