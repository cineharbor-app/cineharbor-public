// After the act Core looks, and says only what it found: done, "the Mac did not erase it", or not known. Judged
// against the census taken right before the act. Made-up lists; the tool that erases is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, during, eraseIt, setup, ERASE_PENDING, LIBRARY_ID, NEW_ID, SSD_ID } from './erasemac.ts';
import { saidKind } from '../src/system/diskeraserules.ts';

type Env = ReturnType<typeof setup>;
type View = { phase: string; sentence: string; add: { mount: string; uuid: string } | null; addWhy: string | null; missing: string[]; result: { uuid: string; mount: string; partKept: string } | null };
const view = async (env: Env) => (await env.erase.status()).job as View;
const notes = (env: Env) => env.state.get<unknown[]>(ERASE_PENDING) ?? [];
const erase = (env: Env, argv: string[], more: () => void = () => {}, code = 0, id?: string) => (env.mac.eraseNow(argv, id), more(), Promise.resolve({ code, said: code ? 'Error: something' : 'Finished' }));

test('done: the new volume under the asked name, on an outside disk, mounted, of the asked format, the old id gone, the census whole', async () => {
  const env = setup();
  await eraseIt(env);
  const v = await view(env);
  assert.equal(v.phase, 'done');
  assert.deepEqual(v.result, { uuid: NEW_ID, mount: '/Volumes/Library 2', name: 'Library 2', fsType: 'apfs', device: 'disk7s1', partKept: 'yes' } as never);
  assert.equal(v.sentence, 'done');
  assert.deepEqual(v.add, { mount: '/Volumes/Library 2', uuid: NEW_ID });
  assert.deepEqual(notes(env), []);
});

test('the tool seen to end with an error while the new volume is there is done: the look decides, not the exit code', async () => {
  const env = setup();
  env.mac.tool = (argv) => erase(env, argv, () => {}, 1);
  await eraseIt(env);
  assert.equal((await view(env)).phase, 'done');
});

test('a Mac that keeps the volume\'s id over the erase: done when that volume bears the new name and is empty, not known when 5 GB are on it', async () => {
  const kept = setup();
  kept.mac.tool = (argv) => erase(kept, argv, () => {}, 0, SSD_ID);
  await eraseIt(kept);
  assert.equal((await view(kept)).phase, 'done');

  const full = setup();
  full.mac.tool = (argv) => erase(full, argv, () => void (full.mac.vol(SSD_ID)!.used = 5e9), 0, SSD_ID);
  await eraseIt(full);
  assert.equal((await view(full)).phase, 'unknown');

  const files = setup();
  files.mac.tool = (argv) => erase(files, argv, () => void (files.mac.dirs['/Volumes/Library 2'] = ['.fseventsd', 'Films']), 0, SSD_ID);
  await eraseIt(files);
  assert.equal((await view(files)).phase, 'unknown');
});

test('another disk of the census gone after the act is never done: not known, with that disk\'s name, and the note stays', async () => {
  const env = setup();
  env.mac.tool = (argv) => erase(env, argv, () => void (env.mac.noOld = true));
  await eraseIt(env);
  const v = await view(env);
  assert.equal(v.phase, 'unknown');
  assert.deepEqual(v.missing, ['Library Disk old']);
  assert.equal(v.sentence, 'unknownOthers');
  assert.equal(notes(env).length, 1);
});

test('another disk of the census gone, the old volume as it was and an error seen: never "the Mac did not erase it"', async () => {
  const env = setup();
  env.mac.tool = async () => ((env.mac.noOld = true), { code: 1, said: 'Error' });
  await eraseIt(env);
  const v = await view(env);
  assert.equal(v.phase, 'unknown');
  assert.equal(v.sentence, 'unknownOthers');
});

test('a disk that was plugged in after the census does not count against it', async () => {
  const env = setup();
  env.mac.noOld = true;
  env.mac.tool = (argv) => erase(env, argv, () => void (env.mac.noOld = false));
  await eraseIt(env);
  assert.equal((await view(env)).phase, 'done');
});

test('a library disk that is not at its place at the look is never done', async () => {
  const env = setup();
  env.mac.tool = (argv) => erase(env, argv, () => void (env.mac.vol(LIBRARY_ID)!.mount = null));
  await eraseIt(env);
  assert.equal((await view(env)).phase, 'unknown');
});

test('a volume of the asked name is not enough: of another format, on a disk that is not outside, or bearing a library disk\'s id, it is not done', async () => {
  const wrongFormat = setup();
  wrongFormat.mac.tool = (argv) => erase(wrongFormat, argv, () => void (wrongFormat.mac.vol(NEW_ID)!.fs = 'exfat'));
  await eraseIt(wrongFormat);
  assert.equal((await view(wrongFormat)).phase, 'unknown');

  const inside = setup();
  inside.mac.tool = (argv) => erase(inside, argv, () => void (inside.mac.externalXml = inside.mac.externalXml.replace('<string>disk6</string></array></dict>', '</array></dict>')));
  await eraseIt(inside);
  assert.equal((await view(inside)).phase, 'unknown');

  const library = setup();
  library.mac.tool = (argv) => erase(library, argv, () => void library.w.filed.push({ root: '/Volumes/Library 2/CineHarbor', uuid: NEW_ID }));
  await eraseIt(library);
  assert.equal((await view(library)).phase, 'unknown');

  const model = setup();
  model.mac.tool = (argv) => erase(model, argv, () => void (model.mac.wholes.disk6.MediaName = 'Another Media'));
  await eraseIt(model);
  assert.equal((await view(model)).phase, 'unknown');
});

test('the new volume mounted somewhere else than its name promises: done, with no Add and the words that say where it is', async () => {
  const env = setup();
  env.mac.tool = (argv) => erase(env, argv, () => void (env.mac.vol(NEW_ID)!.mount = '/Volumes/Library 2 1'));
  await eraseIt(env);
  const v = await view(env);
  assert.equal(v.phase, 'done');
  assert.equal(v.sentence, 'doneOtherMount');
  assert.equal(v.add, null);
  assert.equal(v.addWhy, 'other_mount');
});

test('done while the library\'s list of disks may not change (everything stopped): no Add and its own words, and the button once everything runs — also after a restart of Core', async () => {
  const env = setup();
  await eraseIt(env);
  env.w.locked = 'stop_everything_on';
  let v = await view(env);
  assert.deepEqual([v.sentence, v.add, v.addWhy], ['doneStopped', null, 'stop_everything_on']);
  env.again();
  await env.erase.resume();
  env.w.locked = null;
  v = await view(env);
  assert.deepEqual([v.sentence, v.add], ['done', { mount: '/Volumes/Library 2', uuid: NEW_ID }]);
});

test('Core looks every 10 seconds for 3 minutes, then every minute, and says "not known" after 30 minutes and never before', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: '' });
  const at: number[] = [];
  const arm = during(env, 'diskutil list -plist external', () => void (env.rec()?.phase === 'looking' && at.push(env.mac.t)));
  arm();
  await eraseIt(env);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.deepEqual([...new Set(gaps.slice(0, 18))], [10_000]);
  assert.deepEqual([...new Set(gaps.slice(18))], [60_000]);
  assert.equal(at[at.length - 1] - at[0], 30 * 60_000);
  assert.equal(env.rec()?.phase, 'unknown');
});

test('after "not known" nothing runs by itself, but a read of the card looks: the new volume on that disk under another id ends it done and drops the note', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: '' });
  await eraseIt(env);
  assert.equal((await view(env)).phase, 'unknown');
  const reads = env.mac.asked.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.mac.asked.length, reads, 'something read the Mac by itself after the end');
  // The Mac did erase it after all.
  env.mac.eraseNow(['eraseVolume', 'APFS', 'Library 2', SSD_ID]);
  (env.erase as unknown as { lateLook: unknown }).lateLook = null;
  const v = await view(env);
  assert.equal(v.phase, 'done');
  assert.deepEqual(notes(env), []);
  assert.deepEqual(env.mac.erased.length, 1);
});

test('after "not known", a volume of the asked name that still bears the erased id does not end it by a read of the card', async () => {
  const env = setup();
  env.mac.tool = async () => ({ code: 0, said: '' });
  await eraseIt(env);
  env.mac.eraseNow(['eraseVolume', 'APFS', 'Library 2', SSD_ID], SSD_ID);
  (env.erase as unknown as { lateLook: unknown }).lateLook = null;
  assert.equal((await view(env)).phase, 'unknown');
  assert.equal(notes(env).length, 1);
});

test('the advice after "the Mac did not erase it" goes by the kind of the Mac\'s words; words of no known kind send to Details only', () => {
  assert.equal(saidKind("Error: -69888: Couldn't unmount disk"), 'inUse');
  assert.equal(saidKind('The volume is in use by another program'), 'inUse');
  assert.equal(saidKind('Operation not permitted'), 'notAllowed');
  assert.equal(saidKind('You do not have the privileges to do this'), 'notAllowed');
  assert.equal(saidKind('Could not find disk for the id'), 'gone');
  assert.equal(saidKind('Error: -69877: something this app never saw'), null);
  assert.equal(saidKind(undefined), null);
});

test('the words while it runs say until when: 4 minutes for the check, 10 for the tool, 30 for the look', async () => {
  const env = setup();
  const view0 = await ask(env);
  env.mac.hang = true;
  env.mac.tool = () => new Promise(() => {});
  env.erase.start({ token: view0.token, typed: 'Spare SSD', name: 'Library 2' });
  const checking = (await env.erase.status()).job as { until: number; startedAt: number; sentence: string };
  assert.deepEqual([checking.sentence, checking.until - checking.startedAt], ['checking', 4 * 60_000]);
  for (let i = 0; i < 50 && env.rec()?.phase !== 'erasing'; i++) await new Promise((r) => setImmediate(r));
  const erasing = (await env.erase.status()).job as { until: number; actAt: number; sentence: string };
  assert.deepEqual([erasing.sentence, erasing.until - erasing.actAt], ['erasing', 10 * 60_000]);
  env.mac.hang = false;
  env.again();
  const p = env.erase.resume();
  const looking = (await env.erase.status()).job as { until: number; lookAt: number; sentence: string };
  assert.deepEqual([looking.sentence, looking.until - looking.lookAt], ['lookingUnseen', 30 * 60_000]);
  await p;
});
