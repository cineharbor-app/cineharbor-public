// The rename's long waits and its way back, when the engines did their ordinary work meanwhile (they run from `starting`
// on, often for hours): a title upgraded or deleted, a new episode. And the owner's two answers to the six-hour question.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restartCore, runOn, world, type World } from './diskrenameworld.ts';
import { recentExplained, recentKept, type Snapshot } from '../src/plex/renameplex.ts';
import { DiskRename, renameWords, type RenameRecord } from '../src/system/diskrename.ts';

const ask = (w: World, to = 'Alder') => w.m.request('main', to, 'U-MAIN');
const H = 3_600_000;

/** Runs the machine on in steps of `step` ms (Core's exits answered by a restart) until `done` or `max` steps. */
async function until(w: World, done: (r: RenameRecord) => boolean, step = 60_000, max = 200): Promise<RenameRecord> {
  for (let i = 0; i < max; i++) {
    const e = w.exits;
    await w.m.kick();
    while (w.exits > e || w.rec()?.sweepDue) {
      await restartCore(w);
      if (!w.rec()?.sweepDue) break;
    }
    if (done(w.rec()!)) return w.rec()!;
    w.clock.t += step;
    await w.m.tick();
    if (done(w.rec()!)) return w.rec()!;
  }
  return w.rec()!;
}

/** Radarr's upgrade of Alpha: the old file deleted, a better one beside it, Plex lists the new part (newest added). */
function upgradeAlpha(w: World) {
  const d = w.mac.disks[0];
  d.files = d.files.filter((f) => !f.endsWith('alpha.mkv'));
  d.files.push('/CineHarbor/Movies/Alpha (2001)/alpha.2160p.mkv');
  const it = w.sim.items.find((i) => i.ratingKey === '11')!;
  it.Media = [{ id: 150, Part: [{ id: 1500, file: `${d.mount}/CineHarbor/Movies/Alpha (2001)/alpha.2160p.mkv` }] }];
  it.addedAt = 99_999;
}

/** Radarr's delete of Beta: its file and its Plex item gone. */
function deleteBeta(w: World) {
  const d = w.mac.disks[0];
  d.files = d.files.filter((f) => !f.endsWith('beta.mkv'));
  w.sim.items = w.sim.items.filter((i) => i.ratingKey !== '12');
}

/** Plex scans for ever once the whole scan began (the six-hour question comes), and `onScan` runs at its first refresh. */
function scanForEver(w: World, onScan?: () => void) {
  const real = w.sim.scan.bind(w.sim);
  let first = true;
  w.sim.scan = (s, f) => {
    real(s, f);
    if (w.rec()?.phase === 'plex_scan') {
      if (first && onScan) onScan();
      first = false;
      w.sim.scanning = true;
    }
  };
  return () => {
    w.sim.scan = real;
    w.sim.scanning = false;
  };
}

test('a title the engines deleted after the snapshot does not stop the way back: it ends undone and Plex gets its settings back', async () => {
  const w = world();
  w.sim.mode = 'newitem';
  const release = w.parts.release;
  w.parts.release = async (r) => {
    if (w.rec()?.phase === 'starting') deleteBeta(w);
    return release(r);
  };
  await ask(w);
  const r = await runOn(w, 80);
  assert.equal(r.phase, 'undone', JSON.stringify({ step: r.undoStep, asked: !!r.askedAt, why: r.why }));
  assert.equal(r.why, 'plex_made_again');
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
  assert.deepEqual(w.sim.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies'], 'the new folder went, the old stayed');
  assert.deepEqual(w.sim.deleted, []);
});

test('a title upgraded while Plex scans is not a change of Recently added: the rename ends done, the upgrade counted apart', async () => {
  const w = world();
  const real = w.sim.scan.bind(w.sim);
  let upgraded = false;
  w.sim.scan = (s, f) => {
    if (w.rec()?.phase === 'plex_scan' && !upgraded) ((upgraded = true), upgradeAlpha(w));
    real(s, f);
  };
  await ask(w);
  const r = await runOn(w);
  assert.ok(upgraded);
  assert.equal(r.phase, 'done', JSON.stringify({ why: r.why, step: r.undoStep }));
  assert.equal(r.scanned?.done, 3, 'Beta and the two episodes kept; Alpha counted apart');
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
});

test('a title upgraded while Plex scans does not stop the way back the owner asked for', async () => {
  const w = world();
  const stop = scanForEver(w, () => upgradeAlpha(w));
  await ask(w);
  const asked = await until(w, (r) => !!r.askedAt, H, 40);
  assert.equal(asked.phase, 'plex_scan');
  assert.deepEqual(w.m.answer(asked.id, false), { ok: true });
  stop();
  const r = await runOn(w, 80);
  assert.equal(r.phase, 'undone', JSON.stringify({ step: r.undoStep, asked: !!r.askedAt }));
  assert.equal(r.why, 'owner_asked');
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
  assert.equal(w.sim.items.find((i) => i.ratingKey === '11')!.Media[0].Part[0].file, '/Volumes/Main/CineHarbor/Movies/Alpha (2001)/alpha.2160p.mkv');
  assert.deepEqual(w.sim.sections[0].locations, ['/Volumes/Main/CineHarbor/Movies', '/Volumes/Second/CineHarbor/Movies']);
});

test('"Keep waiting" waits: titles Plex has not found are asked about only after six hours, Plex is asked to look again meanwhile, and a keep gives six more hours', async () => {
  const w = world();
  // Plex finds the two rehearsal titles, then nothing more under the new name.
  const real = w.sim.scan.bind(w.sim);
  w.sim.scan = (s, f) => {
    if (w.rec()?.phase === 'plex_scan') w.sim.mode = 'nothing';
    real(s, f);
  };
  await ask(w);
  const scanning = await until(w, (r) => r.phase === 'plex_scan');
  const from = scanning.scanFrom!;
  const refreshedAt = w.sim.refreshed.length;
  const atFive = await until(w, (r) => !!r.askedAt || w.clock.t - from >= 5 * H, 60_000, 400);
  assert.equal(atFive.askedAt, undefined, 'not asked before six hours');
  assert.equal(atFive.phase, 'plex_scan');
  assert.ok(w.sim.refreshed.length > refreshedAt + 2, 'Plex is asked again for the folders it has not found, now and then');
  assert.ok(w.sim.refreshed.length < refreshedAt + 40, 'not at every minute');
  assert.equal(w.told.filter((t) => /Plex has not found/.test(t)).length, 0);
  const asked = await until(w, (r) => !!r.askedAt, 60_000, 200);
  assert.ok(asked.askedAt! - from >= 6 * H);
  assert.equal(w.told.filter((t) => /Plex has not found/.test(t)).length, 1);
  assert.match(renameWords('asked', asked).en, /after 6 hours/);
  // Keep waiting: Plex is asked to look again soon, and the owner is not asked again for six hours.
  assert.deepEqual(w.m.answer(asked.id, true), { ok: true });
  const keptAt = w.clock.t;
  const before = w.sim.refreshed.length;
  const later = await until(w, (r) => !!r.askedAt || w.clock.t - keptAt >= 5 * H, 60_000, 400);
  assert.equal(later.askedAt, undefined, 'a keep is not answered by the same question within seconds');
  assert.ok(w.sim.refreshed.length > before, 'Plex is asked to look again after a keep');
  assert.equal(w.told.filter((t) => /Plex has not found/.test(t)).length, 1);
  const again = await until(w, (r) => !!r.askedAt, 60_000, 200);
  assert.ok(again.askedAt! - keptAt >= 6 * H);
  assert.equal(w.told.filter((t) => /Plex has not found/.test(t)).length, 2);
});

test('on the way back, titles Plex does not find under the old name: asked after six hours, "Keep waiting" asks Plex again, "Finish without them" ends it with Plex\'s settings given back', async () => {
  const w = world();
  const stop = scanForEver(w);
  await ask(w);
  const first = await until(w, (r) => !!r.askedAt, H, 40);
  assert.deepEqual(w.m.answer(first.id, false), { ok: true });
  stop();
  // From now on Plex finds nothing again: the titles stay listed under the new name only.
  w.sim.mode = 'nothing';
  const atBack = await until(w, (r) => r.phase === 'undoing' && r.undoStep === 'plex_back', 60_000, 100);
  assert.equal(atBack.undoStep, 'plex_back');
  const since = w.clock.t;
  const early = await until(w, (r) => !!r.askedAt || w.clock.t - since >= 5 * H, 60_000, 400);
  assert.equal(early.askedAt, undefined, 'not asked before six hours');
  const asked = await until(w, (r) => !!r.askedAt, 60_000, 200);
  assert.equal(asked.phase, 'undoing');
  assert.ok((asked.backMissing ?? 0) > 0, 'how many titles are not found is kept for the words');
  assert.match(renameWords('asked', asked).en, /old name/);
  // Keep waiting: Plex is asked to look at the old folders again.
  const before = w.sim.refreshed.length;
  assert.deepEqual(w.m.answer(asked.id, true), { ok: true });
  await until(w, () => w.sim.refreshed.length > before, 60_000, 5);
  assert.ok(w.sim.refreshed.length > before, 'a keep on the way back asks Plex again');
  const again = await until(w, (r) => !!r.askedAt, 60_000, 500);
  assert.ok(again.askedAt);
  // Finish without them: the way back ends; the old folders stay, the new ones go, Plex's settings come back.
  assert.deepEqual(w.m.answer(again.id, false), { ok: true });
  const end = await runOn(w, 20);
  assert.equal(end.phase, 'undone');
  assert.equal(w.sim.prefs.autoEmptyTrash, '1');
  assert.deepEqual(w.sim.sections[1].locations, ['/Volumes/Main/CineHarbor/TV']);
  assert.ok(end.warning?.includes('plex_back_not_all'));
});

test('on the way back, the disk away is not "every file gone": nothing is judged and the new folders stay', async () => {
  const w = world();
  const stop = scanForEver(w);
  await ask(w);
  const first = await until(w, (r) => !!r.askedAt, H, 40);
  w.m.answer(first.id, false);
  stop();
  w.sim.mode = 'nothing';
  await until(w, (r) => r.phase === 'undoing' && r.undoStep === 'plex_back', 60_000, 100);
  w.mac.disks[0].away = true;
  const r = await until(w, (x) => x.undoStep !== 'plex_back', 60_000, 30);
  assert.equal(r.undoStep, 'plex_back');
  assert.ok(w.sim.sections[1].locations.includes('/Volumes/Alder/CineHarbor/TV'), 'the new folder stays while nothing can be told');
});

// ---------------------------------------------------------------------------------------------------------------------
// Recently added, judged by order among the titles the engines did not touch.

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  at: 0,
  from: '/Volumes/Main',
  sections: [{ key: '2', title: 'Shows', type: 'show', locations: ['/Volumes/Main/TV'] }],
  items: [
    { key: 'e1', kind: 'episode', section: '2', show: 'sh', season: 's1', media: [{ id: 1, parts: [{ id: 10, file: '/Volumes/Main/TV/a/e1.mkv' }] }] },
    { key: 'm1', kind: 'episode', section: '2', show: 'sh2', season: 's2', media: [{ id: 2, parts: [{ id: 20, file: '/Volumes/Main/TV/b/m1.mkv' }] }] },
    { key: 'm2', kind: 'episode', section: '2', show: 'sh3', season: 's3', media: [{ id: 3, parts: [{ id: 30, file: '/Volumes/Main/TV/c/m2.mkv' }] }] },
  ],
  parents: [],
  recent: { '2': ['s3', 's2', 's1'] },
  deck: {},
  tries: [],
  ...over,
});
const now = (s: Snapshot, patch: (i: Snapshot['items'][number]) => Snapshot['items'][number] = (i) => i) => s.items.map((i) => patch(structuredClone(i)));

test('Recently added: a season that moves to the top because the engines added an episode to it is explained, not a change', () => {
  const s = snap();
  const items = [...now(s), { key: 'e2', kind: 'episode' as const, section: '2', show: 'sh', season: 's1', media: [{ id: 9, parts: [{ id: 90, file: '/Volumes/Alder/TV/a/e2.mkv' }] }] }];
  assert.equal(recentKept(s.recent['2'], ['s1', 's3', 's2'], recentExplained(s, '2', items)), true);
});

test('Recently added: an upgraded title at the top, and a deleted one, are explained; a title Plex moved to the top by itself is not', () => {
  const s = snap();
  const up = now(s, (i) => (i.key === 'm1' ? { ...i, media: [{ id: 7, parts: [{ id: 70, file: '/Volumes/Alder/TV/b/m1.2160p.mkv' }] }] } : i));
  assert.equal(recentKept(s.recent['2'], ['s2', 's3', 's1'], recentExplained(s, '2', up)), true, 'upgraded');
  const gone = now(s).filter((i) => i.key !== 'm2');
  assert.equal(recentKept(s.recent['2'], ['s2', 's1'], recentExplained(s, '2', gone)), true, 'deleted');
  assert.equal(recentKept(s.recent['2'], ['s2', 's3', 's1'], recentExplained(s, '2', now(s))), false, 'moved by itself');
  assert.equal(recentKept(['a', 'b', 'c'], ['a', 'c'], new Set()), true, 'one removed from the middle');
  assert.equal(recentKept(['a', 'b', 'c'], ['n', 'a', 'b'], new Set(['n'])), true, 'one fell off the end');
});

// ---------------------------------------------------------------------------------------------------------------------
// The row's volume ids: the card asks every 15 seconds while the free space changes all the time.

test("each row's volume id is asked of the Mac once a minute at most, whatever else the rows carry, and a page never waits on the Mac for a known row", async () => {
  const w = world();
  let asked = 0;
  let slow: (() => void) | null = null;
  const facts = w.parts.facts;
  w.parts.facts = async (id) => {
    asked++;
    if (slow) await new Promise<void>((r) => (slow = r));
    return facts(id);
  };
  const m = new DiskRename(w.parts);
  const rows = (free: number) => [
    { slug: 'main', root: '/Volumes/Main/CineHarbor', mounted: true, freeBytes: free, sizeBytes: 9, movies: 2 },
    { slug: 'second', root: '/Volumes/Second/CineHarbor', mounted: true, freeBytes: free, sizeBytes: 9, movies: 1 },
  ];
  assert.deepEqual(await m.rowIds(rows(1)), { main: 'U-MAIN', second: 'U-2' });
  assert.equal(asked, 2);
  w.clock.t += 15_000;
  await m.rowIds(rows(2));
  w.clock.t += 15_000;
  await m.rowIds(rows(3));
  assert.equal(asked, 2, 'the free space changing is not a new row');
  // A minute later the Mac is asked again, in the background: the page has its answer at once.
  w.clock.t += 60_000;
  slow = () => {};
  const t0 = Date.now();
  const ids = await Promise.race([m.rowIds(rows(4)), new Promise<'waited'>((r) => setTimeout(() => r('waited'), 500))]);
  assert.deepEqual(ids, { main: 'U-MAIN', second: 'U-2' });
  assert.ok(Date.now() - t0 < 400);
  assert.ok(asked > 2, 'the refresh is on its way');
  (slow as unknown as () => void)();
});

// ---------------------------------------------------------------------------------------------------------------------
// The order of the build (the design's section 10): the report's counts are read on the owner's data before the button.

test('while the rename is closed (set back to closed by a later version), a tap is refused (not_open_yet) and nothing is asked of the Mac', async () => {
  const w = world();
  let asked = 0;
  const facts = w.parts.facts;
  const m = new DiskRename({ ...w.parts, open: () => false, facts: async (id) => (asked++, facts(id)) });
  assert.equal(m.opened(), false);
  assert.deepEqual(await m.request('main', 'Alder', 'U-MAIN'), { ok: false, error: 'not_open_yet' });
  assert.equal(asked, 0);
  assert.equal(w.rec(), null);
});

// ---------------------------------------------------------------------------------------------------------------------
// A row whose id was not read just now (a sleeping disk whose read timed out): nothing said under it, still tappable.

test('a sleeping disk whose id read fails keeps the id read a moment ago for five minutes, so its row does not flip at each refresh', async () => {
  const w = world();
  const facts = w.parts.facts;
  let asleep = false;
  w.parts.facts = async (id) => {
    if (asleep && id === '/Volumes/Second') throw new Error('timeout');
    return facts(id);
  };
  const m = new DiskRename(w.parts);
  const rows = [
    { slug: 'main', root: '/Volumes/Main/CineHarbor', mounted: true },
    { slug: 'second', root: '/Volumes/Second/CineHarbor', mounted: true },
  ];
  assert.deepEqual(await m.rowIds(rows), { main: 'U-MAIN', second: 'U-2' });
  asleep = true;
  w.clock.t += 61_000;
  await m.rowIds(rows); // the page has the last answer; the new one is asked in the background
  await new Promise((r) => setImmediate(r));
  w.clock.t += 61_000;
  assert.deepEqual(await m.rowIds(rows), { main: 'U-MAIN', second: 'U-2' }, 'kept: read two minutes ago');
  assert.deepEqual([...m.rowIdsUnread()], []);
  // Five minutes after the last good read: not known now, said as "not read" (not as another disk).
  w.clock.t += 4 * 60_000;
  await m.rowIds(rows);
  await new Promise((r) => setImmediate(r));
  w.clock.t += 61_000;
  assert.deepEqual(await m.rowIds(rows), { main: 'U-MAIN' });
  assert.deepEqual([...m.rowIdsUnread()], ['second']);
});

test("a disk whose id could not be read is written in the log once, with why, until it is read again", async () => {
  const w = world();
  const facts = w.parts.facts;
  let mode: 'ok' | 'timeout' | 'none' = 'timeout';
  w.parts.facts = async (id) => {
    if (id === '/Volumes/Second' && mode === 'timeout') throw new Error('timeout');
    if (id === '/Volumes/Second' && mode === 'none') return { mountPoint: null, uuid: null, name: null, fsType: null };
    return facts(id);
  };
  const m = new DiskRename(w.parts);
  const rows = [{ slug: 'second', root: '/Volumes/Second/CineHarbor', mounted: true }];
  const said = () => w.log.filter((l) => l.includes('volume id'));
  for (let i = 0; i < 3; i++) {
    w.clock.t += 61_000;
    await m.rowIds(rows);
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(said(), ['Disk rename: the volume id of disk second could not be read just now (timeout); its row says nothing until a tap asks again']);
  mode = 'ok';
  w.clock.t += 61_000;
  await m.rowIds(rows);
  await new Promise((r) => setImmediate(r));
  mode = 'none';
  w.clock.t += 6 * 60_000;
  await m.rowIds(rows);
  await new Promise((r) => setImmediate(r));
  w.clock.t += 61_000;
  await m.rowIds(rows);
  assert.equal(said().length, 2);
  assert.match(said()[1], /disk second could not be read just now \(the Mac did not find it\)/);
});
