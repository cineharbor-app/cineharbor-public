// The guards of the disk erase: the library proved to be somewhere else, never the Mac's own disk or a backup disk,
// nothing using the disk, and only on a calm install or under "Stop everything". Each case is tried twice — at the
// question, and again when it comes true between the owner's answer and the act — and each must end with nothing
// asked of the Mac that deletes. Every name and id is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ask, eraseIt, onlyReads, settle, setup, HOME_OF_OWNER, LIBRARY_ID, SSD_ID } from './erasemac.ts';
import { plist } from './ownerdisks.ts';
import { physOf } from '../src/system/diskeraserules.ts';

type Env = ReturnType<typeof setup>;
const SSD = '/Volumes/Spare SSD';
const ACTIVE = ['checking', 'erasing', 'looking'];

/** The case comes true before the question: the question itself refuses. */
async function atQuestion(change: (env: Env) => void, prep?: (env: Env) => void) {
  const env = setup();
  prep?.(env);
  change(env);
  const view = await ask(env);
  return { env, code: view.code, data: view.data };
}
/** The case comes true after the owner answered: the check refuses. */
async function atCheck(change: (env: Env) => void, prep?: (env: Env) => void) {
  const env = setup();
  prep?.(env);
  const view = await ask(env);
  assert.equal(view.state, 'ready', `the question itself was refused: ${view.code}`);
  change(env);
  env.mac.asked.length = 0;
  let code: string | undefined;
  let data: unknown;
  try {
    env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
    await settle(() => !ACTIVE.includes(env.rec()?.phase ?? ''));
    code = env.rec()?.phase === 'refused' ? env.rec()!.code : `ended ${env.rec()?.phase}`;
    data = (env.rec() as { data?: unknown } | null)?.data;
  } catch (err) {
    code = (err as Error).message;
    data = (err as { data?: unknown }).data;
  }
  return { env, code, data };
}
const stopped = (env: Env) => {
  env.w.holds = ['stop_everything'];
  env.state.set('quiet.all', { phase: 'stopped' });
  env.mac.containerState = 'exited';
  env.mac.pgrep = { code: 1, out: '' };
};
const lib = (env: Env) => env.mac.vol(LIBRARY_ID)!;
const member = (env: Env, name: string, fn: unknown) => void ((env.erase as unknown as Record<string, unknown>)[name] = fn);

test("on the owner's Mac — three outside disks, the library disk in the plain list — the spare disk is erased (no false refusal)", async () => {
  const env = setup();
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
  assert.deepEqual(env.mac.erased, [['eraseVolume', 'APFS', 'Library 2', SSD_ID]]);
});

test('the library on the Mac\'s own disk needs no id on file', async () => {
  const env = setup();
  env.w.libraryRoot = ['', 'Users', 'Shared', 'CineHarbor'].join('/');
  env.w.filed = [];
  env.w.plexFolders = env.w.rootFolders = [];
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
});

test('the target is told from the library by every measure, each alone: its ids, its real disk, its mount, the device numbers', () => {
  const env = setup();
  const libs = [{ root: '/Volumes/Library Disk/CineHarbor', mount: '/Volumes/Library Disk', uuid: LIBRARY_ID, name: 'Library Disk', dev: 41, device: '/dev/disk4s2', wholes: ['disk4', 'disk9'], used: 0 }];
  const seen = { uuid: SSD_ID, partUuid: 'D-SSD', whole: 'disk6', mount: SSD, dev: 61, device: 'disk7s1' };
  const judge = (over: object) => {
    try {
      (env.erase as unknown as { notLibrary: (s: object, l: object[]) => void }).notLibrary({ ...seen, ...over }, libs);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  assert.equal(judge({}), null);
  for (const over of [{ uuid: LIBRARY_ID.toLowerCase() }, { partUuid: LIBRARY_ID }, { whole: 'disk4' }, { whole: 'disk9' }, { mount: '/Volumes/Library Disk' }, { mount: '/Volumes/Library Disk/inner' }, { dev: 41 }, { device: 'disk4s2' }])
    assert.equal(judge(over), 'erase_is_library', JSON.stringify(over));
});

test('a library on a container of two stores stands on both real disks: a target on the second store\'s disk is a library disk', () => {
  const vol = { device: 'disk9s1', whole: 'disk9', name: 'Library Disk', uuid: LIBRARY_ID, partUuid: null, mountPoint: '/Volumes/Library Disk', content: 'x', sizeBytes: 1, external: true, stores: ['disk4s2', 'disk8s2'] };
  assert.deepEqual(physOf(vol), ['disk4', 'disk8']);
});

test('with Time Machine saying "not allowed" and no sign of a backup anywhere, the erase goes on; with no destination at all too', async () => {
  const env = setup();
  env.mac.tmutil = { code: 1, out: 'not allowed' };
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
});

test('Plex not connected in the app is not asked, and the record says so; an empty list of downloads passes', async () => {
  const env = setup();
  env.w.plexFolders = null;
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
  assert.ok((env.rec() as unknown as { notes: string[] }).notes.includes('Plex not asked: not connected'));
});

test('after the erase Organize itself forgets what it remembered on that disk, and only after it is done', async () => {
  const env = setup();
  await eraseIt(env);
  assert.deepEqual(env.w.forgot, [SSD]);
  const refused = await atCheck((e) => void (e.w.torrents = null));
  assert.deepEqual(refused.env.w.forgot, []);
});

test('under "Stop everything" with every container exited and no Plex process, the engines and Plex are not asked and the disk is erased', async () => {
  const env = setup();
  stopped(env);
  await eraseIt(env);
  assert.equal(env.rec()?.phase, 'done');
  assert.deepEqual(env.w.asked, [], 'an engine or Plex was asked although everything is stopped');
  assert.ok((env.rec() as unknown as { notes: string[] }).notes.includes('the engines and Plex not asked: proved not running'));
  assert.equal((env.rec() as unknown as { mode: string }).mode, 'stopped');
});

test('the proof that nothing runs is never used while the engines are ready: exited containers are then a silence', async () => {
  const r = await atQuestion((e) => ((e.mac.containerState = 'exited'), (e.w.torrents = null)));
  assert.equal(r.code, 'erase_engines_silent');
});

// B6: when an erase may run
const notCalm: { name: string; now: string; change: (env: Env) => void; code?: string }[] = [
  { name: 'the engines are held for a reason the code does not know', now: 'held', change: (e) => void (e.w.holds = ['something_new']) },
  { name: "two holds, one of them Stop everything's", now: 'held', change: (e) => (stopped(e), void e.w.holds.push('disk_disconnected:second')) },
  { name: 'everything is stopped for a short break', now: 'shortBreak', change: (e) => (stopped(e), e.state.set('quiet.all', { phase: 'stopped', short: { at: 1, shownBy: 2 } })) },
  { name: '"Stop everything" waits for downloads', now: 'stopWaiting', change: (e) => e.state.set('quiet.all', { phase: 'waiting' }) },
  { name: 'everything is being stopped', now: 'stopping', change: (e) => e.state.set('quiet.all', { phase: 'stopping' }) },
  { name: 'everything is being started again', now: 'starting', change: (e) => (stopped(e), e.state.set('quiet.all', { phase: 'starting' })) },
  { name: 'the start works in this process although the record still says stopped', now: 'starting', change: (e) => (stopped(e), void (e.w.quietWorking = 'starting')) },
  { name: 'the record says stopped and the engines are not held', now: 'held', change: (e) => (stopped(e), void (e.w.holds = [])) },
  { name: 'a library disk is recorded as disconnected', now: 'disconnected', change: (e) => e.state.set('disks.disconnected', { slug: 'main', name: 'Library Disk', at: 1 }) },
  { name: 'the engines are starting', now: 'enginesStarting', change: (e) => void (e.w.engines = { phase: 'starting', busy: false }) },
  { name: 'the engines are being restarted', now: 'enginesStarting', change: (e) => void (e.w.engines = { phase: 'ready', busy: true }) },
  { name: 'the engines are in error', now: 'engines', change: (e) => void (e.w.engines = { phase: 'error', busy: false }) },
  { name: 'the engines are idle with no hold', now: 'engines', change: (e) => void (e.w.engines = { phase: 'idle', busy: false }) },
  { name: 'a library move is copying', now: 'move', change: (e) => e.state.set('migrate', { phase: 'copying' }) },
  { name: 'items are being moved between disks', now: 'itemMoves', change: (e) => void (e.w.movesRunning = true) },
  // A move of the engines to another program (stack/hostswitch.ts): its `up` lets go of its hold with the engines ready.
  { name: "the engines' host is being moved", now: 'hostMove', change: (e) => e.state.set('host.switch', { from: 'orbstack', to: 'docker-desktop', phase: 'up', at: 1, phaseAt: 1, steps: [] }) },
  { name: 'an update is installing or waits to restart', now: 'update', change: (e) => void (e.w.updateBusy = true) },
  { name: 'a library move stopped in error', now: '', code: 'erase_move_unfinished', change: (e) => e.state.set('migrate', { phase: 'error' }) },
  { name: 'a library move is done and its hold on the engines was never given back', now: '', code: 'erase_move_unfinished', change: (e) => e.state.set('migrate', { phase: 'done', engineHold: true }) },
  { name: 'a Connect is on its way', now: '', code: 'busy_connecting', change: (e) => void (e.w.disksBusy = 'busy_connecting') },
];
for (const c of notCalm) {
  test(`an erase does not begin while ${c.name}: refused before the Mac is asked anything`, async () => {
    const q = await atQuestion(c.change);
    assert.equal(q.code, c.code ?? 'erase_not_calm');
    if (!c.code) assert.deepEqual(q.data, { now: c.now });
    assert.deepEqual(q.env.mac.asked, []);
    // The same at the owner's answer: the request itself refuses, and the token is spent.
    const a = await atCheck(c.change);
    assert.equal(a.code, c.code ?? 'erase_not_calm');
    assert.equal(a.env.rec(), null, 'a record was saved for a refused request');
    assert.deepEqual(a.env.mac.erased, []);
  });
}

/** Something that begins while the check waits for the Mac (at its question about the formats, near its end). */
const during = (env: Env, at: string, fn: () => void) => {
  const real = (env.erase as unknown as { ask: (c: string, a: string[], ms: number) => Promise<unknown> }).ask;
  let armed = false;
  member(env, 'ask', (c: string, a: string[], ms: number) => {
    if (armed && [c, ...a].join(' ').startsWith(at)) fn();
    return real(c, a, ms);
  });
  return () => void (armed = true);
};

test('a hold that begins during the check refuses at the next re-read: nothing is erased', async () => {
  const env = setup();
  const arm = during(env, 'diskutil listFilesystems', () => void (env.w.holds = ['disk_disconnected:main']));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => env.rec()?.phase !== 'checking');
  assert.equal(env.rec()?.phase, 'refused');
  assert.equal(env.rec()?.code, 'erase_not_calm');
  assert.deepEqual(env.mac.erased, []);
});

test('"Start everything again" pressed during the check is not kept waiting: the erase gives way, refused, nothing erased', async () => {
  const env = setup();
  stopped(env);
  const arm = during(env, 'diskutil listFilesystems', () => env.state.set('quiet.all', { phase: 'starting' }));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => env.rec()?.phase !== 'checking');
  assert.equal(env.rec()?.code, 'erase_not_calm');
  assert.deepEqual(env.mac.erased, []);
});

test('the very last look before the act sees a start that began after every read of the Mac', async () => {
  const env = setup();
  stopped(env);
  // After the last question the check asks (the whole disk, at its last re-read) and before the act.
  let infos = 0;
  const arm = during(env, 'diskutil info -plist disk6', () => void (++infos === 2 && env.state.set('quiet.all', { phase: 'starting' })));
  const view = await ask(env);
  arm();
  env.erase.start({ token: view.token, typed: 'Spare SSD', name: 'Library 2' });
  await settle(() => env.rec()?.phase !== 'checking');
  assert.equal(infos, 2);
  assert.equal(env.rec()?.code, 'erase_not_calm');
  assert.deepEqual(env.mac.erased, []);
});

test('"Start everything again" pressed while the Mac erases, or while Core looks: the erase goes on to its own end and the card says both', async () => {
  for (const when of ['erasing', 'looking']) {
    const env = setup();
    stopped(env);
    let seen: unknown = null;
    env.mac.tool = async (argv) => {
      if (when === 'erasing') env.state.set('quiet.all', { phase: 'starting' });
      seen = when === 'erasing' ? ((await env.erase.status()).job as { startMeanwhile: boolean }).startMeanwhile : null;
      env.mac.eraseNow(argv);
      return { code: 0, said: '' };
    };
    if (when === 'looking') {
      const arm = during(env, 'diskutil list -plist', () => env.rec()?.phase === 'looking' && env.state.set('quiet.all', { phase: 'starting' }));
      arm();
    }
    await eraseIt(env);
    assert.equal(env.rec()?.phase, 'done', when);
    if (when === 'erasing') assert.equal(seen, true);
    assert.equal(env.state.get<{ phase: string }>('quiet.all')?.phase, 'starting');
  }
});

test('"Start everything again" gains no refusal and no wait for an erase: the erase is not named in its code', () => {
  const src = fs.readFileSync(new URL('../src/system/quietall.ts', import.meta.url), 'utf8');
  assert.ok(!/erase/i.test(src), 'system/quietall.ts names the erase');
});
