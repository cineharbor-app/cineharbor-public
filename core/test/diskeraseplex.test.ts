// The erase sheet's "Remove it from Plex" (Nov 23): Plex kept a library folder on a disk that is no longer a library
// disk, and the erase refused with no way out in the app. Only a folder under that disk's own mount point, read by
// its volume id at the tap, is taken out; "could not find out" means "do not". Every name and id is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, settle, setup, HOME_OF_OWNER, LIBRARY_ID, SSD_ID } from './erasemac.ts';
import { dropFolders, type DropResult } from '../src/plex/dropfolders.ts';
import { EraseRefusal } from '../src/system/diskerase.ts';
import { oneFolderWriter, writerLimits } from '../src/plex/folderwriter.ts';

const SSD = '/Volumes/Spare SSD';

type Section = { key: string; title: string; type: string; locations: string[] };
const usual = (): Section[] => [
  { key: '1', title: 'Films', type: 'movie', locations: ['/Volumes/Library Disk/CineHarbor/Movies', `${SSD}/CineHarbor/Movies`, '/Volumes/Spare SSD 1/Films'] },
  { key: '2', title: 'Shows', type: 'show', locations: ['/Volumes/Library Disk/CineHarbor/TV', `${SSD}/CineHarbor/TV`] },
];
function withPlex(env: ReturnType<typeof setup>, o: { silent?: boolean; sections?: Section[] } = {}) {
  const sections = o.sections ?? usual();
  const calls: string[] = [];
  const side = {
    sections: async () => {
      if (o.silent) throw new Error('timeout');
      return sections.map((s) => ({ ...s, locations: [...s.locations] }));
    },
    setFolders: async (s: { key: string }, l: string[]) => {
      calls.push(`put ${s.key}`);
      sections.find((x) => x.key === s.key)!.locations = [...l];
    },
    refreshSection: async (k: string) => void calls.push(`scan ${k}`),
  };
  env.w.plexFolders = sections.flatMap((s) => s.locations);
  env.world.plexDrop = (pick, opts) => dropFolders(side, pick, opts);
  return { sections, calls, o };
}
type View = { id: string; phase: string; end?: string; why?: string; library?: string; canGive?: string | null; afterRestart?: boolean } | null;
const view = (env: ReturnType<typeof setup>) => env.erase.plexRemoveView() as View;
/** The tap, and then its work behind the saved phase, to its end. */
async function remove(env: ReturnType<typeof setup>, folder: string, give = false) {
  const at = await env.erase.plexRemove(SSD_ID, folder, give);
  await settle(() => view(env)?.phase === 'ended');
  return { at: at as NonNullable<View>, end: view(env)! };
}

const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof EraseRefusal ? e.code : String(e)));

test('the refusal for a Plex folder on a disk that is not a library disk offers to remove it from Plex', async () => {
  const env = setup();
  withPlex(env);
  const view = await ask(env);
  assert.equal(view.code, 'erase_used_by_plex');
  assert.equal(view.data?.offer, 1);
  // Through a link (found by the kernel's device number, not under the mount): said, never offered.
  const env2 = setup();
  env2.w.plexFolders = ['/Volumes/Library Disk/CineHarbor/Movies', `${HOME_OF_OWNER}/films`];
  env2.mac.devs[`${HOME_OF_OWNER}/films`] = 61;
  const v2 = await ask(env2);
  assert.equal(v2.code, 'erase_used_by_plex');
  assert.equal(v2.data?.offer, undefined);
});

test('"Remove it from Plex" on the erase sheet removes only that disk\'s folder, and the erase can then be asked again', async () => {
  const env = setup();
  const p = withPlex(env);
  const r = await remove(env, `${SSD}/CineHarbor/Movies`);
  assert.equal(r.end.end, 'done');
  assert.deepEqual(p.sections.map((s) => s.locations), [
    ['/Volumes/Library Disk/CineHarbor/Movies', '/Volumes/Spare SSD 1/Films'],
    ['/Volumes/Library Disk/CineHarbor/TV', `${SSD}/CineHarbor/TV`],
  ]);
  assert.deepEqual(env.mac.erased, [], 'nothing was erased by it');
});

test('"Remove it from Plex" refuses a folder that is not under that disk, a library disk, a disk the Mac does not place, and changes nothing', async () => {
  const env = setup();
  const p = withPlex(env);
  assert.equal(await code(env.erase.plexRemove(SSD_ID, '/Volumes/Spare SSD 1/Films')), 'erase_plex_not_on_disk');
  assert.equal(await code(env.erase.plexRemove(SSD_ID, '/Volumes/Library Disk/CineHarbor/Movies')), 'erase_plex_not_on_disk');
  assert.equal(await code(env.erase.plexRemove(LIBRARY_ID, '/Volumes/Library Disk/CineHarbor/Movies')), 'erase_is_library');
  assert.equal(await code(env.erase.plexRemove('not an id', `${SSD}/CineHarbor/Movies`)), 'erase_id_form');
  // The Mac does not answer about the id: "could not find out" means "do not".
  env.mac.dead.push('diskutil info');
  assert.equal(await code(env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`)), 'erase_mac_silent');
  assert.deepEqual(p.calls, []);
  assert.equal(view(env), null, 'a refused tap saves nothing');
});

// Away from home a request lives 100 seconds, and the removal can wait for Plex longer than that (rule 8): the tap is
// saved and answered at once, and the work goes on behind the saved phase.
test('"Remove it from Plex" answers at once and works behind a saved phase; a second tap joins that run, and another folder waits its turn', async () => {
  const env = setup();
  withPlex(env);
  let open!: (r: DropResult) => void;
  const drops: string[] = [];
  env.world.plexDrop = (pick) => (drops.push([`${SSD}/CineHarbor/Movies`, `${SSD}/CineHarbor/TV`].filter(pick).join()), new Promise((r) => (open = r)));
  const first = (await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`)) as NonNullable<View>;
  assert.equal(first.phase, 'working', 'answered before Plex was heard from');
  assert.equal(env.state.get<{ phase: string }>('disks.erase.plexRemove')?.phase, 'working', 'the phase is saved');
  // The same tap again (a double tap, the other device): the same run, Plex is not asked twice.
  const second = (await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`)) as NonNullable<View>;
  assert.equal(second.id, first.id);
  assert.equal(await code(env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/TV`)), 'erase_plex_busy');
  await settle();
  assert.deepEqual(drops, [`${SSD}/CineHarbor/Movies`]);
  open({ outcome: 'done', removed: [`${SSD}/CineHarbor/Movies`], left: [] });
  await settle(() => view(env)?.phase === 'ended');
  assert.deepEqual([view(env)?.id, view(env)?.end], [first.id, 'done']);
  // Ended: the next tap is a new run.
  const third = (await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/TV`)) as NonNullable<View>;
  assert.notEqual(third.id, first.id);
});

test('a Plex that does not answer is said as "the folder may still be listed", and Plex not connected as that', async () => {
  const env = setup();
  const p = withPlex(env, { silent: true });
  assert.equal((await remove(env, `${SSD}/CineHarbor/Movies`)).end.end, 'no_answer');
  assert.deepEqual(p.calls, []);
  // Plex not connected in the app (the token went between the question and the tap).
  const env2 = setup();
  env2.world.plexDrop = async () => null;
  assert.equal((await remove(env2, `${SSD}/CineHarbor/Movies`)).end.end, 'not_connected');
  // Another change of Plex's folders runs right now (a library disk being removed): nothing was tried, and that is said.
  const env3 = setup();
  env3.world.plexDrop = async () => Promise.reject(new Error('busy'));
  assert.equal((await remove(env3, `${SSD}/CineHarbor/Movies`)).end.end, 'busy');
  // No Plex at all in this install's wiring: refused at the tap.
  const env4 = setup();
  assert.equal(await code(env4.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`)), 'erase_plex_silent');
});

test('a removal that waited its turn behind another change of Plex\'s folders and gave up is said as busy, never as "Plex did not answer"', async () => {
  const env = setup();
  const p = withPlex(env);
  const saved = writerLimits.waitMs;
  writerLimits.waitMs = 50;
  // Another writer (an add of a library disk's folder) holds the one turn for longer than the wait limit.
  let free!: () => void;
  const other = oneFolderWriter(() => new Promise<void>((r) => (free = r)));
  try {
    await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`, false);
    // The writer's wait is a real timer: wait for the end in real time, a few times its limit at most.
    for (let i = 0; i < 100 && view(env)?.phase !== 'ended'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(view(env)?.end, 'busy', 'Plex was never asked, so nothing was tried');
    assert.deepEqual(p.calls, []);
  } finally {
    free();
    await other;
    writerLimits.waitMs = saved;
  }
});

test('a removal that outlives its limit is said as not answered, and what it really did is said when it ends', async () => {
  const env = setup();
  withPlex(env);
  let open!: (r: DropResult) => void;
  env.world.plexDrop = () => new Promise((r) => (open = r));
  (env.erase as unknown as { plexLimit: number }).plexLimit = 30;
  await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual([view(env)?.phase, view(env)?.end], ['ended', 'no_answer'], 'nothing waits for ever');
  open({ outcome: 'done', removed: [`${SSD}/CineHarbor/Movies`], left: [] });
  await settle(() => view(env)?.end === 'done');
  assert.equal(view(env)?.end, 'done');
});

test('a removal cut by a restart of Core is not done again: Plex is asked whether it still lists the folder, and that is what is said', async () => {
  const cut = async (after: (env: ReturnType<typeof setup>) => void) => {
    const env = setup();
    const p = withPlex(env);
    env.world.plexDrop = () => new Promise(() => {});
    await env.erase.plexRemove(SSD_ID, `${SSD}/CineHarbor/Movies`);
    assert.equal(view(env)?.phase, 'working');
    after(env);
    env.again();
    assert.equal(view(env)?.phase, 'working', 'read back as it was saved');
    await env.erase.resume();
    return { env, p };
  };
  // Plex took it before the restart.
  const gone = await cut((env) => (env.w.plexFolders = ['/Volumes/Library Disk/CineHarbor/Movies']));
  assert.deepEqual([view(gone.env)?.phase, view(gone.env)?.end, view(gone.env)?.afterRestart], ['ended', 'done', true]);
  // Plex still lists it: said, and nothing was sent to Plex by the new run.
  const still = await cut(() => {});
  assert.deepEqual([view(still.env)?.end, view(still.env)?.why], ['left', 'cut']);
  assert.deepEqual(still.p.calls, []);
  // Plex does not answer: not known, never "nothing was changed".
  const silent = await cut((env) => (env.w.plexFolders = 'silent'));
  assert.equal(view(silent.env)?.end, 'no_answer');
});

// The only folder of its Plex library (the 0.9.295 review: it was said as "Plex kept the folder"). Plex cannot have a
// library with no folder; the way out in the app is to give that library the library disk's own folder of the same
// kind first — offered only when that folder is there and no Plex library shows it yet (it would show everything twice).
const loneTv = (more: Section[] = []): Section[] => [{ key: '7', title: 'Old shows', type: 'show', locations: [`${SSD}/CineHarbor/TV`] }, ...more];

test('the only folder of its Plex library is said as that, with the library\'s name, and nothing is removed on a guess', async () => {
  const env = setup();
  const p = withPlex(env, { sections: loneTv([{ key: '1', title: 'Films', type: 'movie', locations: ['/Volumes/Library Disk/CineHarbor/Movies'] }]) });
  const r = await remove(env, `${SSD}/CineHarbor/TV`);
  assert.deepEqual([r.end.end, r.end.why, r.end.library, r.end.canGive], ['left', 'only_folder', 'Old shows', '/Volumes/Library Disk/CineHarbor/TV']);
  assert.deepEqual(p.calls, [], 'nothing was sent to Plex');
});

test('the library disk\'s folder is not offered when a Plex library shows it already, when it is not there, or for a library of another kind', async () => {
  const offered = async (sections: Section[], before: (env: ReturnType<typeof setup>) => void = () => {}, folder = `${SSD}/CineHarbor/TV`) => {
    const env = setup();
    before(env);
    withPlex(env, { sections });
    return (await remove(env, folder)).end.canGive;
  };
  const tv = '/Volumes/Library Disk/CineHarbor/TV';
  assert.equal(await offered(loneTv()), tv);
  assert.equal(await offered(loneTv([{ key: '2', title: 'Shows', type: 'show', locations: [tv] }])), null, 'shown already: giving it again would show everything twice');
  assert.equal(await offered(loneTv([{ key: '3', title: 'All', type: 'movie', locations: ['/Volumes/Library Disk'] }])), null, 'shown through a folder above it');
  assert.equal(await offered(loneTv([{ key: '2', title: 'Shows', type: 'show', locations: ['/Volumes/library disk/CineHarbor/TV/'] }])), null, 'the same folder written with a closing slash and other capitals counts as shown');
  assert.equal(await offered(loneTv([{ key: '4', title: 'One show', type: 'show', locations: [`${tv}/Some Show`] }])), null, 'a folder inside it is shown: given whole, that show would be there twice');
  assert.equal(await offered(loneTv(), (env) => env.mac.gone.push(tv)), null, 'the folder is not on the library disk');
  assert.equal(await offered(loneTv(), (env) => (env.mac.vols = env.mac.vols.filter((v) => v.name !== 'Library Disk'))), null, 'the library disk is away');
  assert.equal(await offered([{ key: '9', title: 'Songs', type: 'artist', locations: [`${SSD}/Music`] }], () => {}, `${SSD}/Music`), null, 'no folder of that kind in the library');
});

test('with the yes, the library gets the library disk\'s folder first and only then loses its old one; without a folder to give, the yes changes nothing', async () => {
  const env = setup();
  const p = withPlex(env, { sections: loneTv() });
  const r = await remove(env, `${SSD}/CineHarbor/TV`, true);
  assert.equal(r.end.end, 'done');
  assert.deepEqual(p.sections[0].locations, ['/Volumes/Library Disk/CineHarbor/TV']);
  assert.deepEqual(p.calls, ['put 7', 'put 7', 'scan 7']);
  // Shown already by another library: nothing to give, so nothing is changed and it is said as the only folder.
  const env2 = setup();
  const p2 = withPlex(env2, { sections: loneTv([{ key: '2', title: 'Shows', type: 'show', locations: ['/Volumes/Library Disk/CineHarbor/TV'] }]) });
  const r2 = await remove(env2, `${SSD}/CineHarbor/TV`, true);
  assert.deepEqual([r2.end.end, r2.end.why, r2.end.canGive], ['left', 'only_folder', null]);
  assert.deepEqual(p2.calls, []);
});
