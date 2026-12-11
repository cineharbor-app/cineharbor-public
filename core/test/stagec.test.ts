import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoViewingWaits } from '../src/system/nowatch.ts';
import { BINDS_KEY, PlacementStage, STAGE_KEY, diskTakesDownloadsNow, diskTakesTitlesNow, placementStageLines, placementStageSection, stageBGateLine } from '../src/system/placementstage.ts';
import { DAY_MS } from '../src/system/stageclock.ts';
import { STAGE_C_KEY, type StageCRecord } from '../src/system/stagec.ts';
import { placeFor, type DiskIn } from '../src/system/placement.ts';

const T0 = Date.parse('2026-12-01T20:00:00Z');
const H = 3_600_000;

function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, structuredClone(v))) };
}

type Disk = { slug: string; name: string; root: string; downloads?: string; parked?: { since: number; why: string; open?: string[] } | null };

/**
 * A made-up Mac after stage (b): the fast disk, the first hard disk (birch) taking new titles since T0, two empty hard
 * disks after it. The engines' start sets the disks up as the provisioning does and looks at each from inside; the link
 * probe of each disk passes unless the test says otherwise.
 */
function afterB(o: { fs?: Record<string, string | null>; linkFails?: string[]; notSeen?: string[]; clientsStayParked?: string[] } = {}) {
  const s = store();
  const clock = { t: T0 };
  const w = {
    watching: false,
    starts: [] as (string[] | null)[],
    logs: [] as string[],
    settings: {} as { diskDownloads?: boolean },
    imports: [] as { lib_disk: string; result: string; cause?: string | null; at: number }[],
    probed: [] as string[],
    locked: null as string | null,
  };
  const disks: Disk[] = [
    { slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' },
    { slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor', downloads: 'on', parked: null },
    { slug: 'cedar', name: 'Cedar', root: '/Volumes/Cedar/CineHarbor' },
    { slug: 'dogwood', name: 'Dogwood', root: '/Volumes/Dogwood/CineHarbor' },
  ];
  const fsMap = o.fs ?? {};
  const waits = new NoViewingWaits({ state: s, nobody: () => !w.watching, now: () => clock.t, log: () => {} });
  const links = {
    ask: (d: string) => {
      const all = s.get<Record<string, unknown>>('placement.links') ?? {};
      if (all[d]) return 'already';
      s.set('placement.links', { ...all, [d]: { phase: 'waiting for no viewing', nonce: 'n', since: clock.t } });
      return 'saved';
    },
    of: (d: string) => (s.get<Record<string, { phase: string }>>('placement.links') ?? {})[d] ?? null,
    run: async (d: string) => {
      w.probed.push(d);
      const out = o.linkFails?.includes(d) ? 'failed' : 'passed';
      s.set('placement.links', { ...(s.get<Record<string, unknown>>('placement.links') ?? {}), [d]: { phase: out, nonce: 'n', since: clock.t, ...(out === 'failed' ? { why: 'stat: 1 links' } : {}) } });
      return out as 'passed' | 'failed';
    },
    resumeAtStart: () => {},
  };
  const stage = new PlacementStage({
    state: s,
    settings: () => w.settings,
    waits,
    stack: {
      applyAndWait: async (x?: { oneByOne?: readonly string[] }) => {
        w.starts.push(x?.oneByOne ? [...x.oneByOne] : null);
        const on = disks.filter((d) => (d.downloads ?? 'off') !== 'off');
        const clients = (d: Disk) => (d.parked || o.clientsStayParked?.includes(d.slug) ? { sonarr: 'parked', radarr: 'parked' } : { sonarr: 'open', radarr: 'open' });
        s.set('placement.diskSetup', { at: clock.t + 1, disks: Object.fromEntries(on.map((d) => [d.slug, { folders: 'made', categories: 'set', clients: clients(d) }])), leftovers: [] });
        s.set('placement.qbitMounts', on.map((d) => d.slug));
        s.set('placement.seen', { at: clock.t + 1, by: 'start', disks: Object.fromEntries(on.map((d) => [d.slug, o.notSeen?.includes(d.slug) ? 'not seen' : 'seen'])) });
      },
      status: async () => ({ phase: 'ready' }),
      holds: () => [],
    },
    locked: () => w.locked,
    docker: async () => '{}',
    log: (m) => w.logs.push(m),
    now: () => clock.t,
    disks: { list: () => disks as never, save: (slug, patch) => Object.assign(disks.find((d) => d.slug === slug)!, patch) },
    // As server.ts: the first disk in the list's order that takes no downloads, is there, at least 7.5 TB, and allowed.
    pickDisk: (allowed) => {
      const d = disks.find((x) => x.slug !== 'fast-ssd' && (x.downloads ?? 'off') === 'off' && fsMap[x.slug] !== null && allowed(x.slug));
      return d ? { slug: d.slug, why: 'the first hard disk in the list, 24 TB' } : null;
    },
    fsOf: async (slug) => (slug in fsMap ? fsMap[slug] : slug === 'fast-ssd' ? 'apfs' : 'hfs'),
    torrents: async () => [],
    seedMemory: () => null,
    links: links as never,
    probe: { ask: () => 'already', run: async () => {}, resumeAtStart: async () => {} } as never,
    importRows: (since) => w.imports.filter((r) => r.at >= since),
  });
  // Stage (b) on since T0: binds, probe (HFS+ passed, APFS not), preferences, the first disk's proofs and its turn-on.
  s.set(STAGE_KEY, { stage: 'b', since: T0, by: 'proofs' });
  s.set(BINDS_KEY, { phase: 'done', since: T0 });
  const passed = { write: 'passed', detached: 'passed', reattached: 'seen', startGone: 'passed' };
  s.set('placement.probe', { phase: 'failed', nonce: 'n', since: T0, round: 2, answers: { hfs: passed, apfs: { ...passed, startGone: 'failed' } } });
  s.set('placement.qbitPrefs', { at: T0, triggers: 'set', manual: 'set', categories: { tv: 'had it', movies: 'had it' } });
  s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  s.set('placement.links', { main: { phase: 'passed', nonce: 'n', since: T0 }, birch: { phase: 'passed', nonce: 'n', since: T0 } });
  s.set('placement.clean', { provenAt: T0 });
  s.set('placement.stageB', { slug: 'birch', phase: 'done', since: T0 });
  s.set('placement.qbitMounts', ['birch']);
  s.set('placement.seen', { at: T0, by: 'start', disks: { birch: 'seen' } });
  /** Titles homed on a disk and imported linked there, at a time. */
  const land = (slug: string, n: number, at: number, result = 'linked', cause: string | null = null) => {
    const log = s.get<unknown[]>('placement.log') ?? [];
    s.set('placement.log', [...log, ...Array.from({ length: n }, (_, i) => ({ at: at + i, kind: 'movie', origin: 'owner', disk: slug, why: 'most-room', room: null, reserved: null }))]);
    w.imports.push(...Array.from({ length: n }, (_, i) => ({ lib_disk: slug, result, cause, at: at + i + 1 })));
  };
  const look = async () => {
    await stage.tick();
    await waits.look();
  };
  const rec = () => s.get<StageCRecord>(STAGE_C_KEY) ?? {};
  return { s, w, clock, disks, stage, waits, land, look, rec };
}

test("once the first disk's gate holds (3 titles homed, 3 imports linked, a clean day; play starts not waited for), the next hard disk takes downloads, its clients parked, through one restart of the download program alone once nobody watches", async () => {
  const r = afterB();
  r.land('birch', 2, T0 + H);
  // Wanted titles re-pointed there are no new titles homed.
  r.s.set('placement.log', [...(r.s.get<unknown[]>('placement.log') ?? []), ...[1, 2, 3].map((i) => ({ at: T0 + 2 * H + i, kind: 'movie', origin: 're-point', disk: 'birch', why: 'most-room', room: null, reserved: null }))]);
  r.clock.t = T0 + DAY_MS + H;
  await r.look();
  assert.deepEqual(r.rec(), {}, 'two titles are not enough');
  r.land('birch', 1, T0 + 2 * H);
  r.w.watching = true;
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'waiting for no viewing', 'the next hard disk in the list (the fast disk is skipped)');
  assert.equal(r.disks[2].downloads, undefined, 'nothing saved on the disk before nobody watches');
  assert.equal(r.w.starts.length, 0);
  assert.equal(r.s.get<{ stage: string }>(STAGE_KEY)?.stage, 'b');
  r.w.watching = false;
  await r.waits.look();
  assert.deepEqual(r.w.starts, [['qbittorrent']], 'one restart: the download program alone, one engine at a time');
  assert.equal(r.disks[2].downloads, 'on');
  assert.equal(r.disks[2].parked?.why, 'link-proof');
  assert.equal(r.s.get<{ stage: string }>(STAGE_KEY)?.stage, 'c');
  assert.equal(r.rec().cedar?.phase, 'link probe', 'set up and seen from inside: its own link probe is asked');
  assert.equal(r.disks[3].downloads, undefined, 'one disk at a time');
});

test('a disk of stage (c) passes its own link probe, then both its clients open with no canary, and it joins placement by the most room', async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + DAY_MS + H;
  await r.look(); // its turn-on
  await r.look(); // its link probe, through the wait
  assert.deepEqual(r.w.probed, ['cedar'], "the disk's own probe (Main's passed in stage (a))");
  assert.equal(r.disks[2].parked, null, 'both clients open');
  assert.equal(r.rec().cedar?.phase, 'done');
  assert.equal(r.rec().cedar?.joinedAt, r.clock.t);
  assert.equal(r.w.starts.length, 2, 'the restart with its mount, then one set-up for its clients');
  assert.equal(r.s.get('placement.canary'), null, 'no canary: the first disk proved the routing');
  assert.match(r.w.logs.join('\n'), /disk 4 joins: new titles go by the most room/);
  // Placement: the empty disk that joined has the most room, the fast disk and a disk not joined are left out.
  const d = (slug: string, free: number, downloads: DiskIn['downloads']): DiskIn => ({ slug, mounted: true, sizeBytes: 24e12, freeBytes: free, downloads, reserved: 0 }) as DiskIn;
  const out = placeFor({ kind: 'movie', origin: 'owner', showDisk: null, override: null, disks: [d('main', 6e12, 'on'), d('birch', 20e12, 'on'), d('cedar', 23.9e12, 'on'), d('dogwood', 24e12, 'off')] });
  assert.equal(out.disk, 'cedar');
  assert.deepEqual(placementStageLines(r.s.get, { libraryDisks: r.disks as never }, r.clock.t)[0].broken, []);
  // Its imports are links now (a copy onto it is marked), and a hand pick for one of its titles lands there.
  assert.equal(diskTakesDownloadsNow(r.disks[2] as never, true), true);
  assert.equal(diskTakesTitlesNow(r.disks[2] as never, r.s.get('placement.stageB'), true), true);
  assert.equal(diskTakesTitlesNow(r.disks[3] as never, r.s.get('placement.stageB'), true), false, 'a disk not joined');
});

test('the disks join one at a time, a day apart: the next waits for a clean day from the last one’s first linked import, or from when it joined while nothing landed on it', async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + DAY_MS + H;
  await r.look();
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'done');
  const joined = r.clock.t;
  // Twelve hours later, nothing landed on it: not yet.
  r.clock.t = joined + 12 * H;
  await r.look();
  assert.equal(r.rec().dogwood, undefined);
  // A first linked import at 20 h: the day counts from it.
  r.land('cedar', 1, joined + 20 * H);
  r.clock.t = joined + DAY_MS + H;
  await r.look();
  assert.equal(r.rec().dogwood, undefined, 'a day from when it joined is not enough once an import landed');
  r.clock.t = joined + 20 * H + DAY_MS + 2;
  await r.look();
  assert.equal(r.rec().dogwood?.phase, 'link probe');
  await r.look();
  assert.equal(r.rec().dogwood?.phase, 'done');
  // Every hard disk takes downloads; nothing more is turned on, nothing restarts.
  const n = r.w.starts.length;
  r.clock.t += 5 * DAY_MS;
  await r.look();
  assert.equal(r.w.starts.length, n);
  assert.equal(r.disks[0].downloads, undefined, 'the fast disk never takes downloads');
  // With nothing landed: a clean day from when it joined is the gate.
  const q = afterB();
  q.land('birch', 3, T0 + H);
  q.clock.t = T0 + DAY_MS + H;
  await q.look();
  await q.look();
  q.clock.t += DAY_MS + 1;
  await q.look();
  assert.equal(q.rec().dogwood?.phase, 'link probe', 'a day with no mark since it joined');
});

test("a mark on the stage's lines or an import copied with no known cause holds the next disk", async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  r.land('birch', 1, T0 + 3 * H, 'copied', 'unnamed');
  r.clock.t = T0 + 2 * DAY_MS;
  await r.look();
  assert.deepEqual(r.rec(), {});
  const l = stageBGateLine(r.s.get, r.disks as never, undefined, { rows: r.w.imports as never }, r.clock.t)!;
  assert.match(l.detail!, /1 import onto it copied with no known cause/);
  // A clean day counts from the last mark.
  const m = afterB();
  m.land('birch', 3, T0 + H);
  m.s.set('placement.cleanB', { lastBroken: T0 + 20 * H });
  m.clock.t = T0 + DAY_MS + H;
  await m.look();
  assert.deepEqual(m.rec(), {});
  m.clock.t = T0 + 44 * H + 1;
  await m.look();
  assert.ok(m.rec().cedar);
});

test('the fast disk, a disk whose file system did not pass the probe and a disk not connected never join', async () => {
  const r = afterB({ fs: { cedar: null, dogwood: 'apfs' } });
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + 2 * DAY_MS;
  await r.look();
  await r.look();
  assert.deepEqual(r.rec(), {});
  assert.equal(r.w.starts.length, 0);
  assert.deepEqual(r.disks.map((d) => d.downloads ?? 'off'), ['off', 'on', 'off', 'off']);
});

test("a disk whose link probe fails drains, no other disk is turned on, and State now marks it for the lead; the first disk's titles are untouched", async () => {
  const r = afterB({ linkFails: ['cedar'] });
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + DAY_MS + H;
  await r.look();
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'failed');
  assert.equal(r.disks[2].downloads, 'draining');
  assert.equal(r.disks[1].downloads, 'on');
  assert.equal(r.disks[1].parked, null);
  r.clock.t += 5 * DAY_MS;
  await r.look();
  assert.equal(r.rec().dogwood, undefined);
  assert.match(placementStageLines(r.s.get, { libraryDisks: r.disks as never }, r.clock.t)[0].broken.join(), /stage \(c\) stopped at disk 4: its link probe did not pass \(stat: 1 links\)/);
});

test('a disk not seen from inside the download program waits before its link probe; a set-up that did not come back parked takes it back', async () => {
  const r = afterB({ notSeen: ['cedar'] });
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + DAY_MS + H;
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'inside check');
  await r.look();
  assert.deepEqual(r.w.probed, []);
  // The 30-minute look of the manager sees it now.
  r.s.set('placement.seen', { at: r.clock.t + 5, by: 'again', disks: { birch: 'seen', cedar: 'seen' } });
  await r.look();
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'done');
  // Clients that read back still parked when opened: the disk takes no new titles, marked.
  const p = afterB({ clientsStayParked: ['cedar'] });
  p.land('birch', 3, T0 + H);
  p.clock.t = T0 + DAY_MS + H;
  await p.look();
  await p.look();
  assert.equal(p.rec().cedar?.phase, 'failed');
  assert.equal(p.disks[2].downloads, 'closed');
});

test('the kill switch stops stage (c): nothing is turned on and nothing restarts; a locked library waits', async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + 2 * DAY_MS;
  r.w.settings.diskDownloads = false;
  await r.look();
  assert.deepEqual(r.rec(), {});
  r.w.settings.diskDownloads = true;
  r.w.locked = 'organize_running';
  await r.look();
  assert.equal(r.rec().cedar?.phase, 'waiting for no viewing');
  assert.equal(r.w.starts.length, 0);
  // The kill switch turned on while the disk's turn waits: nothing is done when nobody watches.
  r.w.locked = null;
  r.w.settings.diskDownloads = false;
  await r.waits.look();
  assert.equal(r.w.starts.length, 0);
  assert.equal(r.disks[2].downloads, undefined);
});

test("a restart of Core in the middle of a disk's turn-on reads its outcome at the next look and restarts nothing", async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  r.clock.t = T0 + DAY_MS + H;
  // Cut after the disk was saved on and the engines' start set it up, before the outcome was read.
  Object.assign(r.disks[2], { downloads: 'on', parked: { since: r.clock.t, why: 'link-proof' } });
  r.s.set(STAGE_C_KEY, { cedar: { phase: 'applying', since: r.clock.t, asked: r.clock.t } });
  r.s.set('placement.diskSetup', { at: r.clock.t + 1, disks: { birch: { folders: 'made', categories: 'set', clients: { sonarr: 'open', radarr: 'open' } }, cedar: { folders: 'made', categories: 'set', clients: { sonarr: 'parked', radarr: 'parked' } } }, leftovers: [] });
  r.s.set('placement.qbitMounts', ['birch', 'cedar']);
  r.s.set('placement.seen', { at: r.clock.t + 1, by: 'start', disks: { birch: 'seen', cedar: 'seen' } });
  await r.stage.tick();
  assert.equal(r.rec().cedar?.phase, 'link probe');
  assert.equal(r.w.starts.length, 0);
  // Cut while opening its clients: read, nothing made again.
  r.s.set(STAGE_C_KEY, { cedar: { phase: 'opening', since: r.clock.t, asked: r.clock.t } });
  r.disks[2].parked = null;
  r.s.set('placement.diskSetup', { at: r.clock.t + 2, disks: { cedar: { folders: 'made', categories: 'set', clients: { sonarr: 'open', radarr: 'open' } } }, leftovers: [] });
  await r.stage.tick();
  assert.equal(r.rec().cedar?.phase, 'done');
  assert.equal(r.w.starts.length, 0);
});

test('State now says per disk where stage (c) stands, and the gate of the next disk; play starts are said, not waited for', async () => {
  const r = afterB();
  r.land('birch', 3, T0 + H);
  const starts = { disks: [{ disk: 'birch', n: 2, medianMs: 9000, worstMs: 20000 }], baseline: { stored: null } };
  let l = stageBGateLine(r.s.get, r.disks as never, starts, { rows: r.w.imports as never }, T0 + 12 * H)!;
  assert.match(l.detail!, /disk 3: gate to the next hard disk not yet \(clean 0\.5 of 1 day\)/);
  assert.match(l.detail!, /disk 3 play starts: 2, median 9\.0 s, worst 20\.0 s \(said, not waited for\)/);
  r.clock.t = T0 + DAY_MS + H;
  await r.look();
  await r.look();
  l = stageBGateLine(r.s.get, r.disks as never, starts, { rows: r.w.imports as never }, r.clock.t)!;
  assert.equal(l.state, 'stage (c): disk 3 since stage (b); disk 4 joined');
  assert.match(l.detail!, /disk 4: joined 2026-12-02T21:00Z, link probe passed, no import on it yet/);
  assert.match(l.detail!, /disk 4: gate to the next hard disk not yet \(clean 0\.0 of 1 day since it joined \(no import on it yet\)\)/);
  assert.deepEqual(l.broken, []);
  assert.match(placementStageSection(r.s.get, { libraryDisks: r.disks as never }), /\nStage \(c\): disk 4 joined 2026-12-02T21:00Z, link probe passed\n/);
});

test("the re-point's hundreds of wanted titles never push the new titles the gate counts out of the placement log", async () => {
  const { capPlaceLog } = await import('../src/system/placement.ts');
  const news = [1, 2, 3].map((i) => ({ at: i, disk: 'birch', origin: 'owner' }));
  const repoints = Array.from({ length: 600 }, (_, i) => ({ at: 10 + i, disk: 'birch', origin: 're-point' }));
  const kept = capPlaceLog([...news, ...repoints, { at: 1000, disk: 'main', origin: 'list' }]);
  assert.equal(kept.length, 500);
  assert.deepEqual(kept.filter((e) => e.origin !== 're-point').map((e) => e.at), [1, 2, 3, 1000]);
  assert.equal(kept[kept.length - 2].at, 609, 'the newest re-points are kept');
  // Under the cap nothing goes; with no re-point to drop, the oldest go.
  assert.equal(capPlaceLog(news).length, 3);
  assert.deepEqual(capPlaceLog(Array.from({ length: 502 }, (_, i) => ({ at: i, origin: 'owner' }))).map((e) => e.at).slice(0, 2), [2, 3]);
});
