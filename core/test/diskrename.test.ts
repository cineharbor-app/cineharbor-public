// The rename of a library disk from the app: the machine, its way back, and every restart in between.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { restartCore, runOn, world } from './diskrenameworld.ts';
import { HOLD, renameBusy, renameHoldsInstall, renameStateLine, torrentsUnchecked, RENAME_KEY } from '../src/system/diskrename.ts';
import { storedPathCounts } from '../src/system/renamepaths.ts';

const ask = (w: ReturnType<typeof world>, to = 'Alder', slug = 'main', uuid = 'U-MAIN') => w.m.request(slug, to, uuid);

test('the main disk is renamed end to end: the disk by its id, every stored path, the engines started, Plex keeps every title by its part, the old folder goes, Plex settings come back', async () => {
  const w = world();
  const r0 = await ask(w);
  assert.equal(r0.ok, true);
  const r = await runOn(w);
  assert.equal(r.phase, 'done', JSON.stringify({ why: r.why, refusal: r.refusal, log: w.log }));
  assert.deepEqual(w.mac.renames, ['U-MAIN -> Alder']);
  assert.equal(w.exits, 1, 'Core exits once, for the sweep');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Alder/CineHarbor');
  assert.equal(storedPathCounts(w.db, '/Volumes/Main').reduce((n, x) => n + x.starts, 0), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.stackDir, 'library-disk.json'), 'utf8')), { root: '/Volumes/Alder/CineHarbor', uuid: 'U-MAIN' });
  assert.deepEqual(w.holds, []);
  // Plex: the same keys and part ids, the files under the new name, the old folder gone, the other disk's kept.
  assert.deepEqual(w.sim.sections[0].locations, ['/Volumes/Alder/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies']);
  assert.deepEqual(w.sim.sections[1].locations, ['/Volumes/Alder/CineHarbor/TV']);
  assert.equal(w.sim.items.find((i) => i.ratingKey === '11')!.Media[0].Part[0].file, '/Volumes/Alder/CineHarbor/Movies/Alpha (2001)/alpha.mkv');
  assert.equal(w.sim.items.length, 5, 'no item made again, none deleted');
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
  assert.equal(w.sim.prefs.ScheduledLibraryUpdatesEnabled, '1');
  assert.equal(r.plexPrefs, undefined);
  assert.deepEqual(r.tries?.map((t) => `${t.kind}:${t.outcome}`), ['movie:same_part', 'episode:same_part']);
  assert.equal(r.scanned?.done, 4);
  assert.equal(r.torrentsChecked, true);
  assert.ok(w.told.some((t) => /now called "Alder"/.test(t)));
  assert.equal(renameBusy(w.state), false);
});

test('another library disk keeps its slug: only its root and its name change', async () => {
  const w = world();
  assert.equal((await ask(w, 'Cedar', 'second', 'U-2')).ok, true);
  const r = await runOn(w);
  assert.equal(r.phase, 'done', JSON.stringify({ why: r.why, refusal: r.refusal, log: w.log }));
  assert.deepEqual(w.settings.get().libraryDisks, [{ slug: 'second', name: 'Cedar', root: '/Volumes/Cedar/CineHarbor' }]);
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.stackDir, 'extra-disks.json'), 'utf8')), { '/Volumes/Cedar/CineHarbor': 'U-2' });
});

test('a rename saves its intent before the engines stop, and a restart right after the tap carries it on', async () => {
  const w = world();
  // The background drive is not let run: the tap's own answer only.
  const kick = w.m.kick.bind(w.m);
  w.m.kick = () => Promise.resolve();
  const r = await ask(w);
  assert.equal(r.ok, true);
  assert.equal(w.rec()!.phase, 'stopping');
  assert.deepEqual(w.holds, [], 'nothing stopped by the request itself');
  w.m.kick = kick;
  // Core restarts here.
  await restartCore(w);
  const end = await runOn(w);
  assert.equal(end.phase, 'done');
});

test('a second tap, or a tap from a second device, while a rename runs is refused and starts nothing', async () => {
  const w = world();
  w.m.kick = () => Promise.resolve();
  const [a, b] = await Promise.all([ask(w), ask(w, 'Birch')]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal(((a.ok ? b : a) as { error: string }).error, 'rename_running');
  assert.equal(((await ask(w, 'Birch')) as { error: string }).error, 'rename_running');
  assert.equal(w.rec()!.toName, a.ok ? 'Alder' : 'Birch');
});

test('a library move that is not done, or done with something still to bring back, refuses the rename and its record is not touched', async () => {
  for (const mig of [{ phase: 'switching' }, { phase: 'copying' }, { phase: 'error' }, { phase: 'done', engineHold: true }, { phase: 'done', plexStopped: true }]) {
    const w = world();
    w.state.set('migrate', mig);
    const before = JSON.stringify(w.state.get('migrate'));
    assert.equal(((await ask(w)) as { error: string }).error, 'library_move_running', JSON.stringify(mig));
    assert.equal(JSON.stringify(w.state.get('migrate')), before);
    assert.equal(w.rec(), null);
  }
  const w = world();
  w.state.set('migrate', { phase: 'done', oldNotRenamed: true });
  assert.equal(((await ask(w)) as { error: string }).error, 'old_disk_same_name');
});

test('after a finished library move, the name the new disk had during the copy is free again: it may be given back', async () => {
  // The owner (Nov 26): the copy target was named "Shelf1", the switch named it like the old main disk, and the
  // finished move's record still names "Shelf1" as its target. No disk bears that name now, so it is not taken.
  const w = world();
  w.state.set('migrate', { phase: 'done', sourceName: 'Main', targetName: 'Alder', source: '/Volumes/Main', target: '/Volumes/Alder' });
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.notEqual(r.error, 'name_taken', JSON.stringify(r));
  // The old disk's names stay known (the disk set aside after the switch keeps one of them).
  const w2 = world();
  w2.state.set('migrate', { phase: 'done', sourceName: 'Alder', targetName: 'Birch', source: '/Volumes/Alder', target: '/Volumes/Birch' });
  assert.equal(((await ask(w2, 'Alder old')) as { error: string }).error, 'name_taken');
});

test('a disk erased earlier under the new name does not make that name taken: the erase log is history, not a disk', async () => {
  // The owner (Nov 26): two erases had named a disk "Shelf1"; their log keeps where it was mounted then, and the
  // rename's dry run counted those paths as stored values already under the new name.
  const w = world();
  w.state.set('disks.eraseLog', [{ id: 'e1', newName: 'Alder', result: { uuid: 'U-OLD', mount: '/Volumes/Alder', name: 'Alder', fsType: 'hfs', partKept: 'yes' } }]);
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.notEqual(r.error, 'name_taken', JSON.stringify(r));
  // The log is left as it was: it tells what happened then.
  assert.equal((w.state.get('disks.eraseLog') as { result: { mount: string } }[])[0].result.mount, '/Volumes/Alder');
});

test('an Organize row left under the new name from before does not block the rename: the stale row goes, the real one moves', async () => {
  // Organize keeps one row per file path (unique). A row left from when another disk bore the new name, for the
  // same file as a row under the disk renamed now, made the sweep's dry run collide and the rename refuse.
  const w = world();
  w.db.prepare("INSERT INTO organize_items (kind, path, size, action) VALUES ('movie', ?, 1, 'import')").run('/Volumes/Alder/CineHarbor/Movies/A (2001)/a.mkv');
  w.db.prepare("INSERT INTO organize_items (kind, path, size, action) VALUES ('movie', ?, 1, 'import')").run('/Volumes/Main/CineHarbor/Movies/A (2001)/a.mkv');
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.notEqual(r.error, 'name_taken', JSON.stringify(r));
});

test('a remembered look at a disk that once bore the new name does not block the rename: the old look goes, the disk own look moves', async () => {
  // The owner (Nov 26, fourth refusal; the report named it): the copy target's last look, kept under its old mount
  // in stack.diskLooks, collided with the main disk's look moving onto the same key.
  const w = world();
  w.state.set('stack.diskLooks', { '/Volumes/Main/CineHarbor': { dev: 1 }, '/Volumes/Second/CineHarbor': { dev: 2 }, '/Volumes/Alder/CineHarbor': { dev: 9 } });
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.notEqual(r.error, 'name_taken', JSON.stringify(r));
});

test('the owner\'s whole case at once: a finished move to a disk that bore the new name, its erases, Organize rows and look; the rename goes through', async () => {
  // Every trace the copy target left under its old name on the owner's Mac (Nov 26 reports), together.
  const w = world();
  w.state.set('migrate', { phase: 'done', source: '/Volumes/Main', sourceName: 'Main', target: '/Volumes/Alder', targetName: 'Alder', renamed: false });
  w.state.set('disks.eraseLog', [{ id: 'e1', newName: 'Alder', result: { uuid: 'U-OLD', mount: '/Volumes/Alder', name: 'Alder', fsType: 'hfs', partKept: 'yes' } }]);
  w.db.prepare("INSERT INTO organize_items (kind, path, size, action) VALUES ('movie', ?, 1, 'import')").run('/Volumes/Alder/CineHarbor/.downloads/x.mkv');
  w.state.set('stack.diskLooks', { '/Volumes/Main/CineHarbor': { dev: 1 }, '/Volumes/Second/CineHarbor': { dev: 2 }, '/Volumes/Alder/CineHarbor': { dev: 9 } });
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('a move between disks, Stop everything, a viewing, an import, a Plex scan, a version on trial refuse at the tap; and again right before the engines stop', async () => {
  const cases: [string, (w: ReturnType<typeof world>) => void][] = [
    ['move_running', (w) => (w.movesBusy = true)],
    ['stop_everything_on', (w) => w.state.set('quiet.all', { phase: 'stopped' })],
    ['disk_disconnected', (w) => w.state.set('disks.disconnected', { slug: 'second' })],
    ['viewing_now', (w) => (w.viewing = true)],
    ['imports_running', (w) => (w.importing = true)],
    ['plex_scanning', (w) => (w.sim.scanning = true)],
    ['version_on_trial', (w) => (w.onTrial = true)],
  ];
  for (const [code, set] of cases) {
    const w = world();
    set(w);
    assert.equal(((await ask(w)) as { error: string }).error, code);
    assert.equal(w.rec(), null);
  }
  // The same, true only after the tap: the way back before anything is renamed, the engines never held.
  for (const [code, set] of cases.filter(([c]) => c !== 'stop_everything_on' && c !== 'disk_disconnected')) {
    const w = world();
    const kick = w.m.kick.bind(w.m);
    w.m.kick = () => Promise.resolve();
    assert.equal((await ask(w)).ok, true);
    set(w);
    w.m.kick = kick;
    const r = await runOn(w);
    assert.equal(r.phase, 'undone', code);
    assert.equal(r.why, 'refused_later');
    assert.equal(r.refusal, code);
    assert.deepEqual(w.mac.renames, []);
    assert.deepEqual(w.holds, []);
    assert.equal(w.sim.prefs.autoEmptyTrash, '1', "Plex's settings given back");
  }
});

test('the engines are held before the disk is renamed, and released only after the paths are rewritten', async () => {
  const w = world();
  const seen: string[] = [];
  const rename = w.parts.renameVolume;
  w.parts.renameVolume = async (u, n) => {
    seen.push(`rename held=${w.holds.includes(HOLD)}`);
    return rename(u, n);
  };
  const release = w.parts.release;
  w.parts.release = async (r) => {
    seen.push(`release root=${w.settings.get().libraryRoot}`);
    return release(r);
  };
  await ask(w);
  await runOn(w);
  assert.deepEqual(seen, ['rename held=true', 'release root=/Volumes/Alder/CineHarbor']);
});

test('a restart of Core in each phase ends in done, never in held engines with nobody finishing', async () => {
  for (const cut of ['stopping', 'renaming', 'restarting', 'starting', 'plex_try', 'plex_scan', 'plex_old']) {
    const w = world();
    // The tap's own drive is not let run: each turn below is awaited, so the old Core's drive never runs beside the new one.
    const kick = w.m.kick.bind(w.m);
    w.m.kick = () => Promise.resolve();
    await ask(w);
    w.m.kick = kick;
    // Run until the phase is reached, then a restart (the drive of the old Core is dropped).
    for (let i = 0; i < 40 && w.rec()!.phase !== cut && w.rec()!.phase !== 'done'; i++) {
      const e = w.exits;
      await w.m.kick();
      if (w.exits > e) await restartCore(w);
      w.clock.t += 60_000;
      await w.m.tick();
    }
    await restartCore(w);
    const r = await runOn(w);
    assert.equal(r.phase, 'done', `${cut}: ${r.why} ${w.log.slice(-3).join(' | ')}`);
    assert.deepEqual(w.holds, [], cut);
    assert.equal(w.mac.renames.length, 1, cut);
  }
});

test('the rename sent by a Core that stopped before reading it back: the disk decides (new name: swept; old name: sent once more)', async () => {
  const w = world();
  await ask(w);
  // Cut right after the rename was sent, before its read-back.
  w.parts.renameVolume = async (uuid) => {
    w.mac.renames.push(uuid);
    w.mac.disks[0].mount = '/Volumes/Alder';
    throw new Error('cut');
  };
  const realFacts = w.parts.facts;
  let cut = true;
  w.parts.facts = async (id) => (cut && w.rec()?.renameSent ? { mountPoint: null, uuid: null, name: null, fsType: null } : realFacts(id));
  await w.m.kick();
  cut = false;
  w.state.set(RENAME_KEY, { ...w.rec()!, waitDisk: undefined, phase: 'renaming' });
  await restartCore(w);
  const r = await runOn(w);
  assert.equal(r.phase, 'done');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Alder/CineHarbor');
});

test('a rename the Mac answered with an error but made is taken as made (the disk read back decides)', async () => {
  const w = world();
  w.mac.renameMode = 'error_but_made';
  await ask(w);
  assert.equal((await runOn(w)).phase, 'done');
});

test('a disk mounted as "<new name> 1" after the rename is not taken: the old name comes back and nothing else changed', async () => {
  const w = world();
  w.mac.renameMode = 'numbered';
  const kick = w.m.kick.bind(w.m);
  w.m.kick = () => Promise.resolve();
  await ask(w);
  w.m.kick = kick;
  // The way back renames by the id; the Mac then gives the old name back.
  const rename = w.parts.renameVolume;
  w.parts.renameVolume = async (u, n) => {
    if (w.mac.renames.length) w.mac.renameMode = 'ok';
    return rename(u, n);
  };
  const r = await runOn(w);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'mounted_numbered');
  assert.deepEqual(w.mac.renames, ['U-MAIN -> Alder', 'U-MAIN -> Main']);
  assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
  assert.equal(w.exits, 0, 'nothing swept');
  assert.deepEqual(w.holds, []);
});

test('the Mac that does not rename within its limit: back, nothing else changed', async () => {
  const w = world();
  w.mac.renameMode = 'refuse';
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'rename_refused');
  assert.equal(w.mac.renames.length, 1);
  assert.deepEqual(w.holds, []);
});

test('a disk away in renaming after the rename was sent waits with no end, the engines held, State now marks it after 30 min; back with the new name, the sweep runs', async () => {
  const w = world();
  w.mac.renameMode = 'away';
  await ask(w);
  for (let i = 0; i < 5; i++) {
    await w.m.kick();
    w.clock.t += 60_000;
    await w.m.tick();
  }
  const r = w.rec()!;
  assert.equal(r.phase, 'renaming');
  assert.ok(r.waitDisk);
  assert.deepEqual(w.holds, [HOLD]);
  w.clock.t += 40 * 60_000;
  const line = renameStateLine(w.rec(), { now: w.clock.t, holds: w.holds, settingsRoot: () => '/Volumes/Main/CineHarbor', mounted: () => false });
  assert.ok(line.broken.some((b) => /held for the disk rename for \d+ minutes \(the disk is not connected\)/.test(b)), line.broken.join('|'));
  assert.ok(w.told.some((t) => /not connected/.test(t)));
  // It comes back, under the new name.
  w.mac.disks[0].away = false;
  w.mac.disks[0].mount = '/Volumes/Alder';
  const end = await runOn(w);
  assert.equal(end.phase, 'done');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Alder/CineHarbor');
});

test('a disk away that comes back with its OLD name after the rename was sent: the way back (nothing was renamed)', async () => {
  const w = world();
  w.mac.renameMode = 'away';
  await ask(w);
  await runOn(w, 3);
  w.mac.disks[0].away = false;
  const r = await runOn(w);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'rename_refused');
  assert.deepEqual(w.holds, []);
});

test('a fake docker whose list shows a container running (or does not answer) after the hold sends no rename', async () => {
  for (const mode of ['running', 'silent'] as const) {
    const w = world();
    if (mode === 'running') w.containersRunAnyway = true;
    await ask(w);
    if (mode === 'silent') w.containersAnswer = false;
    const r = await runOn(w);
    assert.deepEqual(w.mac.renames, [], mode);
    assert.equal(r.why, 'engines_not_stopped', mode);
  }
});

test('a viewing that starts after the check before the stop turns back before the rename, with viewing_started', async () => {
  const w = world();
  const proveStop = w.parts.containers;
  let calls = 0;
  w.parts.containers = async () => {
    // Somebody starts watching while the engines go down.
    if (++calls === 1) w.viewing = true;
    return proveStop();
  };
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.why, 'viewing_started');
  assert.deepEqual(w.mac.renames, []);
  assert.deepEqual(w.holds, []);
});

test('the sweep failing in the next Core turns back from the rename step: the disk gets its old name and the stored paths still name it', async () => {
  const w = world();
  await ask(w);
  // A stale key under the new name appears after the tap (the dry run passed): the real sweep throws and rolls back.
  const kick = w.m.kick.bind(w.m);
  await kick();
  assert.equal(w.rec()!.phase, 'restarting');
  w.state.set('other.byFolder', { '/Volumes/Main/CineHarbor': 1, '/Volumes/Alder/CineHarbor': 2 });
  const r = await runOn(w);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'paths_failed');
  assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
  assert.deepEqual(w.holds, []);
});

test('the way back does not rename to the old name while /Volumes/<old> is a folder, or while another listed disk bears it: failed, the engines given back, Try again goes on', async () => {
  for (const block of ['name_folder_left', 'old_disk_same_name'] as const) {
    const w = world();
    await ask(w);
    // Forward until Plex's rehearsal, which then fails (Plex makes the titles again).
    w.sim.mode = 'newitem';
    if (block === 'name_folder_left') {
      const r0 = w.parts.renameVolume;
      w.parts.renameVolume = async (u, n) => {
        await r0(u, n);
        w.mac.folders.add('/Volumes/Main');
      };
    } else w.mac.otherNames.push({ name: 'Main', uuid: 'U-OLD' });
    const r = await runOn(w);
    assert.equal(r.phase, 'failed', block);
    assert.equal(r.blockedBy, block);
    assert.equal(w.mac.renames.length, 1, `${block}: no rename back sent`);
    // The disk (new name) and the stored paths (new name) agree: the engines are given back by the minute check.
    w.clock.t += 60_000;
    await w.m.tick();
    assert.deepEqual(w.holds, [], block);
    assert.equal(renameBusy(w.state), true, 'failed is busy');
    // The owner fixes it; Try again goes on from the step it stopped at.
    assert.equal((await w.m.retry('nope')).ok, false);
    assert.equal((await w.m.retry(r.id)).ok, false, 'still blocked');
    w.mac.folders.delete('/Volumes/Main');
    w.mac.otherNames.length = 0;
    assert.equal((await w.m.retry(r.id)).ok, true);
    const end = await runOn(w);
    assert.equal(end.phase, 'undone', `${block}: ${end.blockedBy}`);
    assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
    assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
  }
});

test('a title Plex made again turns everything back, Core deletes no Plex item, and the new folders go only after every title is found under the old name', async () => {
  const w = world();
  w.sim.mode = 'newitem';
  await ask(w);
  const order: string[] = [];
  const drop = w.parts.dropFolders;
  w.parts.dropFolders = async (pick) => {
    const parts = w.sim.items.filter((i) => ['11', '12', '21', '22'].includes(i.ratingKey)).flatMap((i) => i.Media.flatMap((m) => m.Part.map((p) => p.file)));
    order.push(`drop: all old under Main=${parts.every((f) => f.startsWith('/Volumes/Main/'))}`);
    return drop(pick);
  };
  const r = await runOn(w);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'plex_made_again');
  assert.deepEqual(order, ['drop: all old under Main=true']);
  assert.deepEqual(w.sim.deleted, []);
  assert.deepEqual(w.sim.sections[1].locations, ['/Volumes/Main/CineHarbor/TV']);
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
  assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
  assert.equal(w.exits, 2, 'once forward, once back');
});

test('a new part beside the old in the rehearsal turns back with plex_new_part', async () => {
  const w = world();
  w.sim.mode = 'newpart';
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.why, 'plex_new_part');
  assert.equal(r.phase, 'undone');
});

test('a Plex that drops the missing old folder on the change: recorded, not put back, and the checks decide', async () => {
  const w = world();
  w.sim.mode = 'drop_missing';
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.phase, 'done', `${r.why} ${w.log.slice(-4).join('|')}`);
  assert.deepEqual(r.plexOldDropped?.sort(), ['1', '2']);
});

test('Plex\'s four settings are saved before they are changed and given back; a setting Plex does not list refuses the rename', async () => {
  const w = world();
  delete w.sim.prefs.FSEventLibraryPartialScanEnabled;
  assert.equal(((await ask(w)) as { error: string }).error, 'plex_settings_unknown');
  const w2 = world();
  w2.sim.prefs.autoEmptyTrash = '1';
  const setPrefs = w2.sim;
  let savedFirst = false;
  const side = w2.parts.plex;
  w2.parts.plex = () => {
    const p = side()!;
    return { ...p, setPrefs: async (v: Record<string, string>) => ((savedFirst ||= !!w2.rec()?.plexPrefs), Object.assign(setPrefs.prefs, v)) } as never;
  };
  await ask(w2);
  await runOn(w2);
  assert.equal(savedFirst, true);
  assert.equal(w2.sim.prefs.autoEmptyTrash, '1');
});

test('a Plex music or photo library with a folder on the disk refuses with plex_library_kind', async () => {
  const w = world();
  w.sim.sections.push({ key: '9', title: 'Music', type: 'artist', locations: ['/Volumes/Main/Music'] });
  assert.equal(((await ask(w)) as { error: string }).error, 'plex_library_kind');
});

test('an exFAT or FAT disk is refused with format_not_supported; a disk not the one on file with disk_unknown; another disk at the mount with not_that_disk', async () => {
  for (const fsType of ['exfat', 'msdos']) {
    const w = world({ fsType });
    assert.equal(((await ask(w)) as { error: string }).error, 'format_not_supported');
  }
  const w = world();
  assert.equal(((await ask(w, 'Alder', 'main', 'U-OTHER')) as { error: string }).error, 'not_that_disk');
  fs.writeFileSync(path.join(w.stackDir, 'library-disk.json'), JSON.stringify({ root: '/Volumes/Main/CineHarbor', uuid: 'U-ELSE' }));
  assert.equal(((await ask(w)) as { error: string }).error, 'disk_unknown');
});

test('a download that has not received its file list yet (an empty content path) does not refuse the rename', async () => {
  // The owner (Nov 26, fifth refusal): magnets nobody shares never get their file list, and the download program then
  // gives an empty content path. Its save path is under /data like every other; nothing of it is elsewhere.
  const w = world();
  w.torrents.push({ hash: 'h8', state: 'metaDL', save_path: '/data/.downloads/tv', content_path: '' });
  const r = (await ask(w)) as { ok?: boolean; error?: string };
  assert.notEqual(r.error, 'engines_paths_unknown', JSON.stringify(r));
});

test('a torrent whose save path is not under /data refuses the rename before anything stops', async () => {
  const w = world();
  w.torrents.push({ hash: 'h9', state: 'uploading', save_path: '/downloads', content_path: '/downloads/x' });
  assert.equal(((await ask(w)) as { error: string }).error, 'engines_paths_unknown');
  assert.deepEqual(w.holds, []);
});

test('a name taken by a listed disk, a leftover folder of that name, or a stale stored key under it refuses at the tap', async () => {
  const w = world();
  w.mac.otherNames.push({ name: 'alder', uuid: 'U-DRAWER' });
  assert.equal(((await ask(w)) as { error: string }).error, 'name_taken');
  const w2 = world();
  w2.mac.folders.add('/Volumes/Alder');
  assert.equal(((await ask(w2)) as { error: string }).error, 'name_folder_left');
  const w3 = world();
  w3.state.set('old.record', { '/Volumes/Alder/CineHarbor': 1 });
  assert.equal(((await ask(w3)) as { error: string }).error, 'name_taken');
  const w4 = world();
  w4.mac.listFails = true;
  assert.equal(((await ask(w4)) as { error: string }).error, 'name_unknown');
  assert.equal(((await ask(world(), 'Alder 2')) as { error: string }).error, 'name_numbered');
});

test('a torrent healthy before and missing its files after the start turns the rename back; one already broken before, a partial first list and a seeding one back as stalledUP do not', async () => {
  const w = world();
  await ask(w);
  // A partial first list after the start (h2 not listed yet), h1 seeding as stalledUP: no way back.
  const list = w.parts.torrents;
  let first = true;
  w.parts.torrents = async () => {
    const l = await list();
    if (!l) return l;
    if (first) {
      first = false;
      return l.filter((t) => t.hash !== 'h2').map((t) => (t.hash === 'h1' ? { ...t, state: 'stalledUP' } : t));
    }
    return l;
  };
  const r = await runOn(w);
  assert.equal(r.phase, 'done');
  assert.equal(r.torrentsChecked, true);
  // Now a world where a healthy one breaks after the start.
  const w2 = world();
  await ask(w2);
  const list2 = w2.parts.torrents;
  w2.parts.torrents = async () => {
    const l = await list2();
    return l && w2.rec()?.phase !== 'stopping' && w2.rec()?.tcheck ? l.map((t) => (t.hash === 'h1' ? { ...t, state: 'missingFiles' } : t)) : l;
  };
  const r2 = await runOn(w2);
  assert.equal(r2.why, 'engines_files_missing');
  assert.equal(r2.phase, 'undone');
  // After the way back, the one that broke is rechecked; it did not come back: listed by hash, marked in State now.
  assert.deepEqual(w2.rechecked, ['h1']);
  assert.deepEqual(r2.torrentsNotRecovered, ['h1']);
  assert.ok(renameStateLine(r2, { now: w2.clock.t, holds: [], settingsRoot: () => '/Volumes/Main/CineHarbor', mounted: () => true }).broken.some((b) => /did not come back/.test(b)));
  assert.ok(w2.told.some((t) => /did not come back/.test(t)));
});

test('while the downloads are not checked, Core\'s torrent cleaners are told to do nothing (the duty), and the duty ends when the check passes', async () => {
  const w = world();
  w.m.kick = () => Promise.resolve();
  await ask(w);
  w.m = new (w.m.constructor as typeof import('../src/system/diskrename.ts').DiskRename)(w.parts);
  let sawDuty = false;
  const rel = w.parts.release;
  w.parts.release = async (r) => {
    sawDuty = torrentsUnchecked(w.state);
    return rel(r);
  };
  const r = await runOn(w);
  assert.equal(sawDuty, true);
  assert.equal(r.torrentsChecked, true);
  assert.equal(torrentsUnchecked(w.state), false);
});

test('an update waits in the short steps and not during Plex\'s scan', () => {
  const w = world();
  const set = (p: object) => w.state.set(RENAME_KEY, { phase: 'idle', ...p });
  for (const phase of ['stopping', 'renaming', 'restarting', 'starting']) (set({ phase }), assert.equal(renameHoldsInstall(w.state), true, phase));
  for (const phase of ['plex_try', 'plex_scan', 'plex_old', 'done', 'undone', 'idle']) (set({ phase }), assert.equal(renameHoldsInstall(w.state), false, phase));
  set({ phase: 'undoing', undoStep: 'paths' });
  assert.equal(renameHoldsInstall(w.state), true);
  set({ phase: 'undoing', undoStep: 'plex_back' });
  assert.equal(renameHoldsInstall(w.state), false);
});

test('State now: a hold this version does not know is marked; held for the rename in a phase that does not hold is marked', () => {
  const now = 1e12;
  const base = { now, settingsRoot: () => '/Volumes/Alder/CineHarbor', mounted: () => true };
  assert.ok(renameStateLine(null, { ...base, holds: ['future_reason'] }).broken.some((b) => /does not know/.test(b)));
  assert.deepEqual(renameStateLine(null, { ...base, holds: ['library_switch', 'disk_disconnected:x', 'stop_everything'] }).broken, []);
  const rec = { phase: 'done', which: 'main', phaseAt: now, at: now } as never;
  assert.ok(renameStateLine(rec, { ...base, holds: [HOLD] }).broken.some((b) => /which is done/.test(b)));
  const failed = { phase: 'failed', which: 'main', blockedBy: 'name_folder_left', undoStep: 'rename', phaseAt: now } as never;
  assert.ok(renameStateLine(failed, { ...base, holds: [] }).broken.some((b) => /name_folder_left/.test(b)));
  assert.ok(renameStateLine({ phase: 'plex_scan', which: 'main', phaseAt: now - 7 * 3600_000, scanFrom: now - 7 * 3600_000 } as never, { ...base, holds: [] }).broken.some((b) => /6 hours/.test(b)));
  // The line names no disk.
  assert.ok(!/Main|Alder/.test(renameStateLine({ phase: 'done', which: 'main', fromName: 'Main', toName: 'Alder', phaseAt: now } as never, { ...base, holds: [] }).state));
});

test('the six-hour question: nothing is removed while it waits; "Keep waiting" waits again, "Put everything back" turns back', async () => {
  const w = world();
  await ask(w);
  // Plex never ends its scan.
  let scanning = false;
  const realRefresh = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    realRefresh(s, f);
    if (w.rec()?.phase === 'plex_scan') ((scanning = true), (w.sim.scanning = true));
  };
  for (let i = 0; i < 30 && !w.rec()!.askedAt; i++) {
    const e = w.exits;
    await w.m.kick();
    if (w.exits > e) await restartCore(w);
    w.clock.t += 60 * 60_000;
    await w.m.tick();
  }
  assert.ok(scanning);
  const r = w.rec()!;
  assert.equal(r.phase, 'plex_scan');
  assert.ok(r.askedAt);
  assert.ok(w.sim.sections[1].locations.includes('/Volumes/Main/CineHarbor/TV'), 'the old folder is still there');
  assert.ok(w.told.some((t) => /6 hours/.test(t)));
  assert.equal(w.m.answer(r.id, true).ok, true);
  assert.equal(w.rec()!.askedAt, undefined);
  // Plex still scans: after six more hours it is asked again, and this time everything is put back.
  await w.m.kick();
  for (let i = 0; i < 10 && !w.rec()!.askedAt; i++) {
    w.clock.t += 60 * 60_000;
    await w.m.tick();
    await w.m.kick();
  }
  assert.ok(w.rec()!.askedAt);
  assert.equal(w.m.answer(r.id, false).ok, true);
  w.sim.scanning = false;
  w.sim.scan = realRefresh;
  const end = await runOn(w);
  assert.equal(end.phase, 'undone');
  assert.equal(end.why, 'owner_asked');
});

test("while Plex scans, the record says only Plex's percent (no title is counted yet); after the check, how many titles were kept", async () => {
  const w = world();
  await ask(w);
  // Plex scans for a few minutes after the folders are asked (40 %), then ends. What the record says is read just
  // before the end.
  const realRefresh = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    realRefresh(s, f);
    if (w.rec()?.phase === 'plex_scan') w.sim.scanning = true;
  };
  let during: { done: number; total: number; pct?: number | null; checked?: boolean } | undefined;
  let looks = 0;
  const sleep = w.parts.sleep;
  w.parts.sleep = async (ms) => {
    await sleep!(ms);
    if (w.sim.scanning && ++looks === 60) ((during = w.rec()!.scanned), (w.sim.scanning = false));
  };
  const end = await runOn(w);
  assert.ok(during, 'the scan was seen with its percent');
  assert.notEqual(during.checked, true, 'no title is counted while Plex scans');
  const line = renameStateLine({ ...w.rec()!, phase: 'plex_scan', scanned: during } as never, { now: w.clock.t, holds: [], settingsRoot: () => null, mounted: () => true });
  assert.match(line.state, /Plex scanning: 40 %/);
  assert.doesNotMatch(line.state, /0 of/);
  assert.equal(end.phase, 'done', JSON.stringify({ why: end.why }));
  assert.deepEqual({ done: end.scanned?.done, total: end.scanned?.total, checked: end.scanned?.checked }, { done: 4, total: 4, checked: true });
  assert.match(renameStateLine(end, { now: w.clock.t, holds: [], settingsRoot: () => '/Volumes/Alder/CineHarbor', mounted: () => true }).state, /4 of 4 titles kept/);
});

test('after the way back, a seeding torrent that broke is rechecked and then started once it has checked its files', async () => {
  const w = world();
  w.state.set(RENAME_KEY, { phase: 'undone', id: 'x', which: 'main', uuid: 'U-MAIN', torrentsChecked: false, tcheck: { since: w.clock.t, back: true }, phaseAt: w.clock.t } as never);
  fs.mkdirSync(path.join(w.dataDir, 'rename', 'x'), { recursive: true });
  fs.writeFileSync(path.join(w.dataDir, 'rename', 'x', 'torrents-before.json'), JSON.stringify([{ hash: 'h1', class: 'seeding' }, { hash: 'h2', class: 'stopped' }]));
  w.torrents[0].state = 'missingFiles';
  w.torrents[1].state = 'missingFiles';
  await w.m.torrentRound();
  assert.deepEqual(w.rechecked.sort(), ['h1', 'h2']);
  // The recheck found the files: h1 (it was seeding) is started; h2, stopped by the owner before, is not.
  w.torrents[0].state = 'stoppedUP';
  w.torrents[1].state = 'stoppedUP';
  await w.m.torrentRound();
  assert.deepEqual(w.started, ['h1']);
  w.torrents[0].state = 'uploading';
  w.clock.t += 31 * 60_000;
  await w.m.torrentRound();
  assert.equal(w.rec()!.torrentsChecked, true);
  assert.deepEqual(w.rec()!.torrentsNotRecovered, []);
});

test('a torrent check that turns back while Plex scans: the scan step does not save its next phase over the way back', async () => {
  const w = world();
  // Plex's whole scan goes on; the torrent check, on its own timer, finds a seeding torrent without its files.
  const realScan = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    realScan(s, f);
    if (w.rec()?.phase === 'plex_scan') w.sim.scanning = true;
  };
  let fired = false;
  const sleep = w.parts.sleep!;
  w.parts.sleep = async (ms) => {
    await sleep(ms);
    if (!fired && w.rec()?.phase === 'plex_scan' && w.sim.scanning) {
      fired = true;
      w.torrents[0].state = 'missingFiles';
      await w.m.torrentRound();
      w.sim.scanning = false;
      w.sim.scan = realScan;
    }
  };
  w.m = new (w.m.constructor as typeof import('../src/system/diskrename.ts').DiskRename)(w.parts);
  await ask(w);
  const r = await runOn(w);
  assert.ok(fired);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'engines_files_missing');
  assert.equal(w.settings.get().libraryRoot, '/Volumes/Main/CineHarbor');
});

test('a rename is not refused for a download on another disk that takes downloads; one on a disk that takes none still refuses', async () => {
  const { registerLibraryDisks } = await import('../src/notify/imports.ts');
  try {
    registerLibraryDisks(() => [{ slug: 'birch-disk', root: '/Volumes/Birch/CineHarbor', downloads: 'on' }, { slug: 'elm-disk', root: '/Volumes/Elm/CineHarbor' }]);
    const w = world();
    w.torrents.push({ hash: 'h10', state: 'uploading', save_path: '/disks/birch-disk/.disk-downloads', content_path: '/disks/birch-disk/.disk-downloads/Made.Up.Film' });
    const r = (await ask(w)) as { ok?: boolean; error?: string };
    assert.notEqual(r.error, 'engines_paths_unknown', JSON.stringify(r));
    const w2 = world();
    w2.torrents.push({ hash: 'h11', state: 'uploading', save_path: '/disks/elm-disk/.disk-downloads', content_path: '/disks/elm-disk/.disk-downloads/x' });
    assert.equal(((await ask(w2)) as { error: string }).error, 'engines_paths_unknown');
  } finally {
    registerLibraryDisks(() => []);
  }
});

test("a disk whose downloads are on, closed or draining cannot be renamed: its name is the download program's bind", async () => {
  for (const downloads of ['on', 'closed', 'draining']) {
    const w = world();
    w.settings.update({ libraryDisks: [{ slug: 'second', name: 'Second', root: '/Volumes/Second/CineHarbor', downloads: downloads as 'on' }] });
    const r = (await ask(w, 'Cedar', 'second', 'U-2')) as { ok?: boolean; error?: string };
    assert.equal(r.error, 'disk_downloads_on', downloads);
    assert.equal(w.rec(), null, 'nothing saved');
  }
  // Off again: it can be renamed.
  const w = world();
  w.settings.update({ libraryDisks: [{ slug: 'second', name: 'Second', root: '/Volumes/Second/CineHarbor', downloads: 'off' }] });
  assert.equal((await ask(w, 'Cedar', 'second', 'U-2')).ok, true);
});

test('after the way back, a recheck the start gate held is asked again at the next round, not taken as asked', async () => {
  const w = world();
  w.state.set(RENAME_KEY, { phase: 'undone', id: 'x', which: 'main', uuid: 'U-MAIN', torrentsChecked: false, tcheck: { since: w.clock.t, back: true }, phaseAt: w.clock.t } as never);
  fs.mkdirSync(path.join(w.dataDir, 'rename', 'x'), { recursive: true });
  fs.writeFileSync(path.join(w.dataDir, 'rename', 'x', 'torrents-before.json'), JSON.stringify([{ hash: 'h1', class: 'seeding' }]));
  w.torrents[0].state = 'missingFiles';
  // Its disk not there for the gate at the first round: nothing rechecked.
  let gateHolds = true;
  const asked: string[] = [];
  (w.m as unknown as { p: { recheck: (h: string[]) => Promise<unknown> } }).p.recheck = async (h) => {
    if (gateHolds) return { done: [], held: h.map((hash) => ({ hash, why: 'disk-away' })) };
    asked.push(...h);
    return { done: h, held: [] };
  };
  await w.m.torrentRound();
  assert.deepEqual(asked, []);
  gateHolds = false;
  await w.m.torrentRound();
  assert.deepEqual(asked, ['h1'], 'asked again once its disk is there');
});
