// The owner's rename of the main disk, Nov 26: the whole scan found 34 titles by a new part beside the old one and
// turned the rename back, and the way back then waited for ever for "the disk" that was connected all along.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOn, world, type World } from './diskrenameworld.ts';
import { renameStateLine } from '../src/system/diskrename.ts';

const ask = (w: World, to = 'Alder') => w.m.request('main', to, 'U-MAIN');

test('the way back gives the disk its old name while the Mac lists the renamed disk: no wait for a disk that is there', async () => {
  const w = world();
  // Turned back after the rename was made (the rehearsal finds a new part), so the way back renames the disk again.
  w.sim.mode = 'newpart';
  await ask(w);
  const r = await runOn(w, 40);
  assert.equal(r.phase, 'undone', JSON.stringify({ step: r.undoStep, wait: r.waitDisk, why: r.why }));
  assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
  assert.deepEqual(w.mac.renames, ['U-MAIN -> Alder', 'U-MAIN -> Main']);
  assert.ok(!w.log.some((l) => /not connected/.test(l)), w.log.filter((l) => /connected|back/.test(l)).join('|'));
});

test('on the way back, another disk that bears the old name still blocks the rename back', async () => {
  const w = world();
  w.sim.mode = 'newpart';
  w.mac.otherNames.push({ name: 'Main', uuid: 'U-OTHER' });
  await ask(w);
  const r = await runOn(w, 40);
  assert.equal(r.phase, 'failed');
  assert.equal(r.blockedBy, 'old_disk_same_name');
});

/** The owner's case at size: `n` more movies on the main disk, Plex listing each one. */
function manyMovies(w: World, n: number) {
  const d = w.mac.disks[0];
  for (let i = 0; i < n; i++) {
    const file = `/CineHarbor/Movies/Title ${i}/t${i}.mkv`;
    d.files.push(file);
    w.sim.items.push({ ratingKey: String(5000 + i), type: 'movie', section: '1', guid: `plex://movie/m${i}`, addedAt: 100 + (i % 800), Media: [{ id: 50_000 + i, Part: [{ id: 500_000 + i, file: `/Volumes/Main${file}` }] }] });
  }
}

/** Refreshes Plex was asked for, with whether its trash emptying was on at that moment. */
function refreshesWithTrash(w: World): { section: string; trash: string; phase: string }[] {
  const out: { section: string; trash: string; phase: string }[] = [];
  const real = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    out.push({ section: s, trash: w.sim.prefs.autoEmptyTrash, phase: w.rec()?.phase ?? '' });
    real(s, f);
  };
  return out;
}

test('a title Plex finds by a new part beside the old one, as the same title with its watched state as before, counts as kept: the rename ends done', async () => {
  const w = world();
  w.sim.newPartFor.add('12');
  const asked = refreshesWithTrash(w);
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.phase, 'done', `${r.why} ${w.log.slice(-4).join('|')}`);
  assert.deepEqual(r.notSame, [{ key: '12', kind: 'movie', outcome: 'new_part_beside_old', watchSame: true }]);
  assert.equal(r.notSameN, 1);
  // The old part (its file now outside every folder of the library) goes with Plex's own trash emptying: one scan of
  // each library once the owner's setting is given back.
  assert.deepEqual([...new Set(asked.filter((a) => a.trash === '1' && a.phase === 'plex_old').map((a) => a.section))].sort(), ['1', '2']);
  assert.deepEqual(w.sim.deleted, []);
});

test('a rename where every title keeps its part asks no scan after Plex settings are given back', async () => {
  const w = world();
  const asked = refreshesWithTrash(w);
  await ask(w);
  const r = await runOn(w);
  assert.equal(r.phase, 'done');
  assert.equal(r.notSame, undefined);
  assert.deepEqual(asked.filter((a) => a.trash === '1'), []);
});

test("the owner's whole scan: 4400 titles by the same part and 34 by a new part beside the old, watched state as before; the rename ends done, not undone", async () => {
  const w = world();
  manyMovies(w, 4430);
  for (let i = 0; i < 34; i++) w.sim.newPartFor.add(String(5000 + i * 100));
  await ask(w);
  const r = await runOn(w, 80);
  assert.equal(r.phase, 'done', `${r.why} ${w.log.slice(-4).join('|')}`);
  assert.ok(w.log.some((l) => /whole scan checked: 4434 kept \(34 by a new part beside the old\), 0 not kept/.test(l)), w.log.filter((l) => /whole scan/.test(l)).join('|'));
  assert.equal(r.notSameN, 34);
  assert.equal(r.notSame?.length, 34);
  assert.ok(r.notSame!.every((x) => x.outcome === 'new_part_beside_old' && x.watchSame));
  assert.equal(w.mac.disks[0].mount, '/Volumes/Alder');
});

test('a title found by a new part that lost where it was stopped turns the rename back as before (plex_new_part)', async () => {
  const w = world();
  manyMovies(w, 200);
  const stopped = w.sim.items.find((i) => i.ratingKey === '5007')!;
  Object.assign(stopped, { viewOffset: 1_200_000, lastViewedAt: 4000 });
  for (const k of ['5003', '5007']) w.sim.newPartFor.add(k);
  // Plex makes the part anew and forgets where the title was stopped.
  const real = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    real(s, f);
    if (stopped.Media[0].Part.length > 1) stopped.viewOffset = 0;
  };
  await ask(w);
  const r = await runOn(w, 80);
  assert.equal(r.phase, 'undone');
  assert.equal(r.why, 'plex_new_part');
  assert.deepEqual(r.notSame?.map((x) => [x.key, x.watchSame]).sort(), [['5003', true], ['5007', false]]);
  assert.equal(w.mac.disks[0].mount, '/Volumes/Main');
});

test('State now names the titles not found by their own part: counts by outcome and their keys, never their names', () => {
  const line = renameStateLine(
    { phase: 'undone', which: 'main', why: 'plex_new_part', phaseAt: 1, fromName: 'Main', toName: 'Alder', notSameN: 3, notSame: [{ key: '7', kind: 'movie', outcome: 'new_part_beside_old', watchSame: true }, { key: '8', kind: 'episode', outcome: 'new_part_beside_old', watchSame: false }, { key: '9', kind: 'movie', outcome: 'new_item', watchSame: null }] } as never,
    { now: 2, holds: [], settingsRoot: () => null, mounted: () => true },
  );
  assert.match(line.detail ?? '', /not found by their own part in the scan: 3 \(new_part_beside_old 2, watched state as before 1; new_item 1\); keys: movie 7 \(new part\), episode 8 \(new part, watched state changed\), movie 9 \(new item\)/);
  assert.ok(!/Main|Alder/.test(JSON.stringify(line)));
});
