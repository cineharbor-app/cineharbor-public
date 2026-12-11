import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NoViewingWaits } from '../src/system/nowatch.ts';
import { BINDS_KEY, PlacementStage, STAGE_KEY, stageBGateLine, bindsStartFailed, longBindsWanted, placementStageLines, placementStageSection, type BindsRecord } from '../src/system/placementstage.ts';
import { stateNow } from '../src/system/statenow.ts';
import { DAY_MS } from '../src/system/stageclock.ts';

const T0 = Date.parse('2026-12-01T20:00:00Z');
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();

function store(init: Record<string, unknown> = {}) {
  const mem = new Map<string, unknown>(Object.entries(init));
  return { mem, get: <T>(k: string) => (mem.has(k) ? (structuredClone(mem.get(k)) as T) : null), set: (k: string, v: unknown) => void (v === null ? mem.delete(k) : mem.set(k, structuredClone(v))) };
}

/** What docker says of a container's binds: long (Mounts) or short (Binds). */
const hostConfig = (long: boolean) =>
  JSON.stringify(long ? { Binds: ['/Users/someone/stack/config/sonarr:/config:rw'], Mounts: [{ Type: 'bind', Source: '/Volumes/Main/CineHarbor', Target: '/data' }] } : { Binds: ['/Users/someone/stack/config/sonarr:/config:rw', '/Volumes/Main/CineHarbor:/data:rw'], Mounts: null });

/**
 * The stage over a made-up world: the stored state, a wait for no viewing whose answer the test sets, the engines (each
 * start written down; the long form is what docker shows once a start was made with it), and docker's inspect.
 */
function world(o: { settings?: { diskDownloads?: boolean }; locked?: string | null } = {}) {
  const s = store();
  const clock = { t: T0 };
  const w = { watching: true, starts: 0, long: false, dockerSilent: false, phase: 'ready', holds: [] as string[], logs: [] as string[], settings: o.settings ?? {}, locked: o.locked ?? null, inspects: 0, oneByOne: null as string[] | null, failStart: null as string | null };
  const waits = new NoViewingWaits({ state: s, nobody: () => !w.watching, now: () => clock.t, log: (m) => w.logs.push(m) });
  const make = () =>
    new PlacementStage({
      state: s,
      settings: () => w.settings,
      waits,
      stack: {
        applyAndWait: async (o?: { oneByOne?: readonly string[] }) => {
          w.starts++;
          w.oneByOne = o?.oneByOne ? [...o.oneByOne] : null;
          w.long = longBindsWanted(s.get);
          // A start that wrote the long form and failed: the manager marks the apply failed (`longBindsFailed`).
          if (w.failStart) {
            bindsStartFailed(s, w.failStart, clock.t);
            w.long = false;
            throw new Error(w.failStart);
          }
        },
        status: async () => ({ phase: w.phase }),
        holds: () => w.holds,
      },
      locked: () => w.locked,
      docker: async (args) => {
        w.inspects++;
        if (w.dockerSilent) throw new Error('docker did not answer');
        assert.deepEqual(args.slice(0, 3), ['inspect', '-f', '{{json .HostConfig}}']);
        return hostConfig(w.long);
      },
      log: (m) => w.logs.push(m),
      now: () => clock.t,
    });
  return { s, w, waits, clock, make };
}

test('the long-form binds wait for no viewing, restart the engines once, and every library bind is then read as a mount', async () => {
  const { s, w, waits, make } = world();
  const stage = make();
  stage.upgrade();
  assert.equal(s.get<{ stage: string }>(STAGE_KEY)?.stage, 'a');
  await stage.tick();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'waiting for no viewing', 'the intent is saved first');
  assert.equal(longBindsWanted(s.get), false, 'nothing is written in the long form before the wait is over');
  await waits.look();
  assert.equal(w.starts, 0, 'a film plays: nothing restarts');
  w.watching = false;
  await waits.look();
  assert.equal(w.starts, 1);
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'done');
  assert.equal(w.inspects, 4, 'qBittorrent, Sonarr, Radarr and Bazarr, each inspected');
  // Later looks restart nothing.
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 1);
  assert.equal(longBindsWanted(s.get), true);
});

test('a restart of Core in the middle of the binds apply checks them at the next start, without another restart', async () => {
  const { s, w, make } = world();
  make().upgrade();
  // Saved as applying, then Core restarted: its own start of the engines wrote the long form.
  s.set(BINDS_KEY, { phase: 'applying', since: T0 } satisfies BindsRecord);
  w.long = true;
  w.dockerSilent = true;
  const again = make();
  await again.tick();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'checking', 'docker silent: not known, never done');
  w.dockerSilent = false;
  await again.tick();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'done');
  assert.equal(w.starts, 0);
});

test('the lead\'s kill switch stops every step of the stage: nothing is saved, nothing restarts; a locked library waits', async () => {
  const off = world({ settings: { diskDownloads: false } });
  const st = off.make();
  st.upgrade();
  await st.tick();
  off.w.watching = false;
  await off.waits.look();
  assert.equal(off.s.get(BINDS_KEY), null);
  assert.equal(off.w.starts, 0);
  // Switched off after the wait was saved: the step does nothing when its turn comes.
  const late = world();
  const st2 = late.make();
  st2.upgrade();
  await st2.tick();
  late.w.settings = { diskDownloads: false };
  late.w.watching = false;
  await late.waits.look();
  assert.equal(late.w.starts, 0);
  assert.equal(late.s.get<BindsRecord>(BINDS_KEY)?.phase, 'waiting for no viewing');
  // Stop everything (the library locked): the binds wait, and are asked again at the next look.
  const locked = world({ locked: 'stop_everything_on' });
  const st3 = locked.make();
  st3.upgrade();
  await st3.tick();
  locked.w.watching = false;
  await locked.waits.look();
  assert.equal(locked.w.starts, 0);
  locked.w.locked = null;
  await st3.tick();
  await locked.waits.look();
  assert.equal(locked.w.starts, 1);
});

test('a library bind still in the short form after the apply is marked in State now and said in the report', async () => {
  const { s, w, waits, make } = world();
  const stage = make();
  stage.upgrade();
  await stage.tick();
  w.watching = false;
  // The engines' start wrote it, but docker still shows the short form.
  (stage as unknown as { d: { stack: { applyAndWait: () => Promise<void> } } }).d.stack.applyAndWait = async () => void w.starts++;
  await waits.look();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'failed');
  const lines = placementStageLines(s.get, {}, T0);
  assert.equal(lines[0].machine, 'Downloads per disk');
  assert.match(lines[0].broken[0], /a library bind in HostConfig\.Binds or missing: qbittorrent: \/data in the short form/);
  const all = stateNow({ now: T0, get: s.get, holds: [], engines: { phase: 'ready' }, placement: {} });
  assert.ok(all.some((l) => l.machine === 'Downloads per disk' && l.broken?.length));
  assert.match(placementStageSection(s.get, {}), /^Stage: \(a\) since .*\nBinds: not as written/);
  // No stage ever turned on: no line.
  assert.deepEqual(placementStageLines(store().get, {}, T0), []);
});

test('the disk-image probe runs first, through the wait for no viewing, and the binds are asked only once it passed', async () => {
  const s = store();
  const w = { watching: true, runs: 0 };
  const waits = new NoViewingWaits({ state: s, nobody: () => !w.watching, now: () => T0, log: () => {} });
  const rec = { phase: 'none' as string };
  const probe = {
    ask: () => (rec.phase === 'none' ? ((rec.phase = 'waiting for no viewing'), s.set('placement.probe', { phase: rec.phase, nonce: 'n', since: T0, answers: {} }), 'saved') : 'already'),
    run: async () => {
      w.runs++;
      s.set('placement.probe', { phase: 'done', nonce: 'n', since: T0, answers: {} });
    },
    resumeAtStart: async () => {},
  };
  const stage = new PlacementStage({ state: s, settings: () => ({}), waits, stack: { applyAndWait: async () => {}, status: async () => ({ phase: 'ready' }), holds: () => [] }, locked: () => null, docker: async () => hostConfig(true), log: () => {}, now: () => T0, probe: probe as never });
  stage.upgrade();
  await stage.tick();
  assert.equal(rec.phase, 'waiting for no viewing', 'the probe first');
  assert.equal(s.get(BINDS_KEY), null, 'no binds asked before the probe passed');
  await waits.look();
  assert.equal(w.runs, 0, 'somebody watches: the probe waits');
  w.watching = false;
  await waits.look();
  assert.equal(w.runs, 1);
  await stage.tick();
  await waits.look();
  assert.equal(w.runs, 1, 'once');
  assert.ok(s.get<BindsRecord>(BINDS_KEY), 'then the binds');
  assert.match(placementStageSection(s.get, {}), /disk-image probe|Proof: disk image/);
});

/** A stage at the step after the probe: the binds checked, the probe passed, the preferences read back as set. */
function enabled(
  o: {
    list?: { state?: string; category?: string; save_path?: string }[] | null;
    links?: (s: ReturnType<typeof store>) => unknown;
    canary?: unknown;
    now?: () => number;
    disks?: { slug: string; name: string; root: string }[];
    /** Each disk's file system as the Mac says it (missing: Journaled HFS+; null: not known). */
    fs?: Record<string, string | null>;
    probe?: unknown;
    migrateAuto?: () => void;
  } = {},
) {
  const s = store();
  const w = { watching: true, starts: 0, list: o.list === undefined ? [] : o.list, logs: [] as string[], settings: {} as { diskDownloads?: boolean } };
  const waits = new NoViewingWaits({ state: s, nobody: () => !w.watching, now: () => T0, log: () => {} });
  const disks = (o.disks ?? [
    { slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' },
    { slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor' },
  ]) as { slug: string; name: string; root: string; downloads?: string; parked?: unknown }[];
  const fsMap = o.fs ?? {};
  const stage = new PlacementStage({
    state: s,
    settings: () => w.settings,
    waits,
    stack: {
      // The start of the engines sets the disks up as the provisioning does (engines/diskdownloads.ts).
      applyAndWait: async () => {
        w.starts++;
        const on = disks.filter((d) => (d.downloads ?? 'off') !== 'off');
        s.set('placement.diskSetup', { at: T0 + 100 + w.starts, disks: Object.fromEntries(on.map((d) => [d.slug, { folders: 'made', categories: 'set', clients: d.parked ? { sonarr: 'parked', radarr: 'parked' } : { sonarr: 'open', radarr: 'open' } }])), leftovers: [] });
        s.set('placement.qbitMounts', on.map((d) => d.slug));
      },
      status: async () => ({ phase: 'ready' }),
      holds: () => [],
    },
    locked: () => null,
    docker: async () => hostConfig(true),
    log: (m) => w.logs.push(m),
    now: o.now ?? (() => T0 + 10),
    probe: { ask: () => 'already', run: async () => {}, resumeAtStart: async () => {} } as never,
    disks: { list: () => disks as never, save: (slug, patch) => Object.assign(disks.find((d) => d.slug === slug)!, patch) },
    // The fast disk is left out (under 7.5 TB): the first hard disk the stage allows.
    pickDisk: (allowed) => {
      const d = disks.find((x) => x.slug !== 'fast-ssd' && (x.downloads ?? 'off') === 'off' && allowed(x.slug));
      return d ? { slug: d.slug, why: 'the first hard disk in the list, 24 TB' } : null;
    },
    fsOf: async (slug) => (slug in fsMap ? fsMap[slug] : 'hfs'),
    torrents: async () => (w.list === null ? null : structuredClone(w.list)),
    seedMemory: () => null,
    links: o.links?.(s) as never,
    canary: o.canary as never,
    migrateAuto: o.migrateAuto,
  });
  stage.upgrade();
  s.set(BINDS_KEY, { phase: 'done', since: T0 });
  s.set('placement.probe', o.probe ?? { phase: 'done', nonce: 'n', since: T0, answers: {} });
  s.set('placement.qbitPrefs', { at: T0, triggers: 'set', manual: 'set', categories: { tv: 'had it', movies: 'had it' } });
  return { s, w, waits, stage, disks };
}

test('stage (a) turns the first hard disk on with its clients parked, only once nobody watches, and says so', async () => {
  const { s, w, waits, stage, disks } = enabled();
  await stage.tick();
  assert.equal(s.get<{ phase: string; slug: string }>('placement.enable')?.phase, 'waiting for no viewing');
  assert.equal(disks[1].downloads, undefined, 'nothing saved on the disk before the wait is over');
  await waits.look();
  assert.equal(w.starts, 0);
  w.watching = false;
  await waits.look();
  assert.equal(w.starts, 1);
  assert.equal(disks[1].downloads, 'on');
  assert.deepEqual(disks[1].parked, { since: T0 + 10, why: 'link-proof' });
  assert.equal(disks[0].downloads, undefined, 'the fast disk stays off');
  assert.equal(s.get<{ phase: string }>('placement.enable')?.phase, 'done');
  const settings = { libraryDisks: disks as never };
  const line = placementStageLines(s.get, settings, T0).find((l) => l.machine === 'Downloads per disk')!;
  assert.deepEqual(line.broken, []);
  assert.equal(line.detail, 'disk 3 downloads on, parked (link-proof)', 'by the report’s own label, never "disk 2" by position');
  // Nothing more is turned on; later looks restart nothing.
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 1);
  // A disk on that the download program does not mount is marked.
  s.set('placement.qbitMounts', []);
  assert.match(placementStageLines(s.get, settings, T0)[0].broken.join(), /disk 3 takes downloads but the download program does not mount it/);
});

const passed = { write: 'passed', detached: 'passed', reattached: 'seen', startGone: 'passed' };
/** The owner's probe of 27 Nov: Journaled HFS+ passed, APFS's start with the disk gone went through. */
const apfsFailed = { phase: 'failed', nonce: 'n', since: T0, round: 2, answers: { hfs: passed, apfs: { ...passed, startGone: 'failed', note: 'the container started with the disk gone' } } };

test('a disk takes downloads only when the probe passed for its own file system: APFS disks are not allowed after APFS failed, and State now says so', async () => {
  const fsMap: Record<string, string | null> = { 'fast-ssd': 'apfs', birch: 'apfs', elm: null, oak: 'hfs' };
  const list = [
    { slug: 'fast-ssd', name: 'Fast SSD', root: '/Volumes/Fast SSD/CineHarbor' },
    { slug: 'birch', name: 'Birch', root: '/Volumes/Birch/CineHarbor' },
    { slug: 'elm', name: 'Elm', root: '/Volumes/Elm/CineHarbor' },
    { slug: 'oak', name: 'Oak', root: '/Volumes/Oak/CineHarbor' },
  ];
  const { s, w, waits, stage, disks } = enabled({ disks: list, fs: fsMap, probe: apfsFailed });
  await stage.tick();
  const en = s.get<{ phase: string; slug: string; fs?: string }>('placement.enable');
  assert.deepEqual([en?.slug, en?.phase, en?.fs], ['oak', 'waiting for no viewing', 'hfs'], 'the APFS disk and the one whose file system is not known are passed over');
  const line = placementStageLines(s.get, { libraryDisks: disks as never }, T0)[0];
  assert.match(line.detail ?? '', /APFS disks: not allowed to take downloads \(a container starts with the disk gone\)/);
  assert.match(line.state, /disk-image probe: passed for Journaled HFS\+ only/);
  assert.deepEqual(line.broken, [], 'one file system passed: the stage goes on, nothing marked');
  // Read again at the step (rule 3): the disk's file system is not known now (erased, another disk in its place).
  fsMap.oak = null;
  w.watching = false;
  await waits.look();
  assert.equal(w.starts, 0, 'nothing restarts');
  assert.equal(disks[3].downloads, undefined);
  const after = s.get<{ phase: string; why?: string }>('placement.enable')!;
  assert.equal(after.phase, 'failed');
  assert.match(after.why ?? '', /its file system \(not known\) did not pass the disk-image probe/);
});

test('a probe that failed on every file system stops the stage before any disk, and State now marks it', async () => {
  const both = { ...apfsFailed, answers: { hfs: { ...passed, startGone: 'failed' }, apfs: apfsFailed.answers.apfs } };
  const { s, stage, disks } = enabled({ probe: both });
  await stage.tick();
  assert.equal(s.get('placement.enable'), null);
  assert.match(placementStageLines(s.get, { libraryDisks: disks as never }, T0)[0].broken.join(), /the disk-image probe did not pass/);
});

test("the next version runs a probe that did not pass once more, through the wait for no viewing, and the report keeps the one before", async () => {
  const { DiskImageProbe, PROBE_KEY, PROBE_PREVIOUS_KEY } = await import('../src/system/placementproof.ts');
  const s = store();
  const w = { watching: true, runs: 0 };
  const waits = new NoViewingWaits({ state: s, nobody: () => !w.watching, now: () => T0, log: () => {} });
  const old = { phase: 'failed', nonce: 'old1', since: T0 - DAY_MS, answers: apfsFailed.answers };
  s.set(PROBE_KEY, old);
  const probe = new DiskImageProbe({
    state: s,
    dataDir: '/nonexistent',
    run: async () => {
      w.runs++;
      throw new Error('no Mac here');
    },
    exists: () => false,
    settleMs: 0,
    log: () => {},
    nonce: () => 'new2',
  });
  const stage = new PlacementStage({ state: s, settings: () => ({}), waits, stack: { applyAndWait: async () => {}, status: async () => ({ phase: 'ready' }), holds: () => [] }, locked: () => null, docker: async () => hostConfig(true), log: () => {}, now: () => T0, probe });
  stage.upgrade();
  await stage.tick();
  assert.equal(s.get<{ phase: string }>(PROBE_KEY)!.phase, 'waiting for no viewing', 'a fresh phase');
  assert.deepEqual(s.get(PROBE_PREVIOUS_KEY), old);
  assert.equal(s.get(BINDS_KEY), null);
  await waits.look();
  assert.equal(w.runs, 0, 'somebody watches: it waits');
  assert.match(placementStageSection(s.get, {}), /Proof: disk image, the run before \(.*\), APFS: .* failed \(the container started with the disk gone\)/);
  assert.match(placementStageLines(s.get, {}, T0)[0].state, /disk-image probe: waiting for no viewing \(run again: the one before did not pass\)/);
});

test('draining turns off only on a list really read with no torrent on the disk', async () => {
  const { s, w, waits, stage, disks } = enabled({ list: null });
  Object.assign(disks[1], { downloads: 'on', parked: { since: T0, why: 'link-proof' } });
  await stage.drain('birch', 'link-proof', async () => void w.starts++);
  assert.equal(disks[1].downloads, 'draining');
  w.watching = false;
  const offs = () => s.get<Record<string, { phase: string }>>('placement.off') ?? {};
  // No answer, a list still loading, a torrent of the disk: it stays draining.
  for (const list of [null, [{ state: 'checkingResumeData' }], [{ state: 'stalledUP', save_path: '/disks/birch/.disk-downloads' }], [{ state: 'stalledUP', category: 'movies-birch', save_path: '/data/.downloads' }]]) {
    w.list = list;
    await stage.tick();
    await waits.look();
    assert.deepEqual(offs(), {}, JSON.stringify(list));
    assert.equal(disks[1].downloads, 'draining');
  }
  // A list really read with nothing of it (Main's downloads only): saved, then turned off once nobody watches.
  w.list = [{ state: 'stalledUP', category: 'tv', save_path: '/data/.downloads' }];
  w.watching = true;
  await stage.tick();
  assert.equal(offs().birch?.phase, 'waiting for no viewing');
  await waits.look();
  assert.equal(disks[1].downloads, 'draining', 'somebody watches: no restart');
  // A torrent lands meanwhile (rule 3): the turn-off is dropped at its step.
  w.watching = false;
  w.list = [{ state: 'downloading', save_path: '/disks/birch/.disk-downloads' }];
  await waits.look();
  assert.equal(disks[1].downloads, 'draining');
  assert.deepEqual(offs(), {});
  w.list = [];
  await stage.tick();
  const before = w.starts;
  await waits.look();
  assert.equal(disks[1].downloads, 'off');
  assert.equal(disks[1].parked, null);
  assert.equal(w.starts, before + 1, 'one restart of the download program, without the disk');
  assert.deepEqual(offs(), {});
  // The kill switch: closed and drained disks stay as they are.
  stage.close('birch');
  assert.equal(disks[1].downloads, 'off', 'close changes only a disk that is on');
});

test("the link probes run Main first once the disk is on; the disk passing opens only the films' client, Main failing stops the stage", async () => {
  for (const mainOut of ['passed', 'failed'] as const) {
    const recs: Record<string, { phase: string; why?: string }> = {};
    const order: string[] = [];
    const { s, w, waits, disks, stage } = enabled({ links: (s) => ({
      ask: (d: string) => (recs[d] ? 'already' : ((recs[d] = { phase: 'waiting for no viewing' }), s.set('placement.links', recs), 'saved')),
      of: (d: string) => (recs[d] as never) ?? null,
      run: async (d: string) => {
        order.push(d);
        recs[d] = { phase: d === 'main' ? mainOut : 'passed', ...(d === 'main' && mainOut === 'failed' ? { why: 'not one inode, 1 links' } : {}) };
        s.set('placement.links', recs);
        return recs[d].phase as 'passed';
      },
      resumeAtStart: () => {},
    }) });
    Object.assign(disks[1], { downloads: 'on', parked: { since: T0, why: 'link-proof' } });
    s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
    await stage.tick();
    assert.deepEqual(order, [], 'nothing before nobody watches');
    w.watching = false;
    await waits.look();
    if (mainOut === 'passed') {
      assert.deepEqual(order, ['main', 'birch']);
      assert.deepEqual(disks[1].parked, { since: T0 + 10, why: 'films-only', open: ['radarr'] });
      assert.equal(w.starts, 1, 'the clients set again, no container made again');
      assert.deepEqual(placementStageLines(s.get, { libraryDisks: disks as never }, T0)[0].broken, []);
    } else {
      assert.deepEqual(order, ['main'], 'the disk is not probed');
      assert.deepEqual(disks[1].parked, { since: T0, why: 'link-proof' }, 'nothing of the disk is opened');
      assert.match(placementStageLines(s.get, { libraryDisks: disks as never }, T0)[0].broken.join(), /link probe failed on Main/);
      assert.match(placementStageSection(s.get, { libraryDisks: disks as never }), /Proof: hard link on Main: did not pass/);
    }
  }
});

test('the canary is looked for only once both link probes passed, and stage (a) is proven at the first look with no mark after its linked import', async () => {
  const looks: string[] = [];
  const clock = { t: T0 };
  const passed = { phase: 'passed' };
  const { s, stage, disks } = enabled({
    now: () => clock.t,
    links: () => ({ ask: () => 'already', of: () => passed, run: async () => 'passed', resumeAtStart: () => {} }),
    canary: { look: async (slug: string) => void looks.push(slug) },
  });
  s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  s.set('placement.links', { main: passed, birch: passed });
  Object.assign(disks[1], { downloads: 'on', parked: { since: T0, why: 'link-proof' } });
  // Cut by a restart between the proof and the opening: the films' client is opened first, then the canary.
  await stage.tick();
  assert.equal((disks[1].parked as { why: string }).why, 'films-only');
  looks.length = 0;
  await stage.tick();
  assert.deepEqual(looks, ['birch']);
  // The disk closed (a routing that failed): no canary look.
  disks[1].downloads = 'closed';
  await stage.tick();
  assert.deepEqual(looks, ['birch']);
  disks[1].downloads = 'on';
  // Imported linked while the stage shows a mark: not proven at that look.
  s.set('placement.canary', { phase: 'imported', n: 1, slug: 'birch', movieId: 5, title: 'Paper Lantern', oldPath: '/data/Movies/P', newPath: '/disks/birch/Movies/P', since: T0, imported: { at: T0, file: 'f', links: 2, result: 'linked' } });
  clock.t = T0 + H;
  s.set('placement.qbitMounts', []); // a mark: the disk on is not mounted
  await stage.tick();
  assert.equal(s.get<{ lastBroken?: number }>('placement.clean')?.lastBroken, T0 + H);
  assert.equal(s.get<{ provenAt?: number }>('placement.clean')?.provenAt, undefined, 'a mark: not proven');
  // The first look with no mark: proven at once, no clean days waited for.
  s.set('placement.qbitMounts', ['birch']);
  clock.t = T0 + H + 60_000;
  await stage.tick();
  assert.equal(s.get<{ provenAt?: number }>('placement.clean')?.provenAt, T0 + H + 60_000);
  assert.match(placementStageSection(s.get, { libraryDisks: disks as never }), /Stage \(a\): proven at/);
});

test('while another step of the stage runs the canary is told so, and State now says why there is no canary yet', async () => {
  const told: [string, string][] = [];
  const passed = { phase: 'passed' };
  const { s, stage, disks } = enabled({
    links: () => ({ ask: () => 'already', of: () => passed, run: async () => 'passed', resumeAtStart: () => {} }),
    canary: { look: async () => {}, waiting: (slug: string, why: string) => void told.push([slug, why]) },
  });
  s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  s.set('placement.links', { main: passed, birch: passed });
  Object.assign(disks[1], { downloads: 'on', parked: { since: T0, why: 'films-only', open: ['radarr'] } });
  // A step of the stage that does not end now (an engines' start waiting on Docker).
  (stage as unknown as { busy: Promise<void> | null }).busy = new Promise(() => {});
  await stage.tick();
  assert.deepEqual(told, [['birch', 'another step of the stage runs']]);
  // The disk closed: nothing to tell.
  disks[1].downloads = 'closed';
  await stage.tick();
  assert.equal(told.length, 1);
  disks[1].downloads = 'on';
  s.set('placement.canaryWait', { slug: 'birch', kind: 'none', why: 'no wanted film fits (monitored missing 4, of them queued 1, not available 2, not under /data 1); the next film added becomes the canary', since: T0, at: T0 });
  const line = placementStageLines(s.get, { libraryDisks: disks as never }, T0).find((l) => l.machine === 'Downloads per disk')!;
  assert.match(line.detail ?? '', /canary: no canary yet — no wanted film fits \(monitored missing 4, of them queued 1, not available 2, not under \/data 1\)/);
  assert.match(placementStageSection(s.get, { libraryDisks: disks as never }), /Proof: routing: no canary yet \(no wanted film fits/);
});

test('the long form is written only while its apply stands: a failed one, or a start that refused it, goes back to the short form', () => {
  for (const [phase, want] of [['applying', true], ['checking', true], ['done', true], ['failed', false], ['waiting for no viewing', false]] as const) {
    const get = (<T,>(k: string) => (k === BINDS_KEY ? ({ phase, since: 1 } as T) : null)) as never;
    assert.equal(longBindsWanted(get), want, phase);
  }
});

test('the kill switch is a way back: nothing new is turned on, and a draining disk still drains and turns off', async () => {
  const { s, w, waits, stage, disks } = enabled({ list: [] });
  w.settings = { diskDownloads: false };
  Object.assign(disks[1], { downloads: 'draining', parked: { since: T0, why: 'draining' } });
  await stage.tick();
  assert.equal(s.get('placement.enable'), null, 'no disk turned on');
  w.watching = false;
  await waits.look();
  assert.equal(disks[1].downloads, 'off', 'drained and turned off');
  assert.equal(w.starts, 1);
});

test('a failed turn-on drains the disk', async () => {
  const { s, w, waits, stage, disks } = enabled();
  await stage.tick();
  // The start that follows does not set the disk up (its categories not read).
  const apply = (stage as unknown as { d: { stack: { applyAndWait: () => Promise<void> } } }).d.stack;
  apply.applyAndWait = async () => {
    w.starts++;
    s.set('placement.diskSetup', { at: T0 + 500, disks: { birch: { folders: 'made', categories: 'not known', clients: { sonarr: 'not saved', radarr: 'not saved' } } }, leftovers: [] });
    s.set('placement.qbitMounts', ['birch']);
  };
  w.watching = false;
  await waits.look();
  assert.equal(s.get<{ phase: string }>('placement.enable')?.phase, 'failed');
  assert.equal(disks[1].downloads, 'draining');
});

test('the canary goes back to Main when the disk closes or the kill switch is turned on', async () => {
  const backs: string[] = [];
  const passed = { phase: 'passed' };
  const { s, w, stage, disks } = enabled({
    links: () => ({ ask: () => 'already', of: () => passed, run: async () => 'passed', resumeAtStart: () => {} }),
    canary: { look: async () => {}, putBack: async (why: string) => void backs.push(why) },
  });
  s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  Object.assign(disks[1], { downloads: 'closed', parked: { since: T0, why: 'films-only', open: ['radarr'] } });
  await stage.tick();
  assert.deepEqual(backs, ['the disk takes no new titles']);
  w.settings = { diskDownloads: false };
  await stage.tick();
  assert.deepEqual(backs, ['the disk takes no new titles', 'the kill switch is on']);
});

test('every restart of the stage waits for an Organize apply to end, as an update does', async () => {
  const { stageLocked } = await import('../src/system/placementstage.ts');
  assert.equal(stageLocked({ library: null, moves: false, updateBusy: 'organize_running' }), 'organize_running');
  assert.equal(stageLocked({ library: null, moves: false, updateBusy: 'disk_erase_running' }), 'disk_erase_running');
  assert.equal(stageLocked({ library: 'stop_everything_on', moves: true, updateBusy: 'organize_running' }), 'stop_everything_on');
  assert.equal(stageLocked({ library: null, moves: true, updateBusy: null }), 'move_running');
  assert.equal(stageLocked({ library: null, moves: false, updateBusy: null }), null);
  // And the binds wait for it: nothing restarts while it says so.
  const { w, waits, make } = world({ locked: 'organize_running' });
  const st = make();
  st.upgrade();
  await st.tick();
  w.watching = false;
  await waits.look();
  assert.equal(w.starts, 0);
});

// ---- Nov 27: the long form's apply made all four engines again at once; the engines' host stalled for 17 minutes ----
const START_FAILED = 'vpn_connect_failed';

test('the long form is applied one engine at a time, the download program last', async () => {
  const { w, waits, make } = world();
  const stage = make();
  stage.upgrade();
  await stage.tick();
  w.watching = false;
  await waits.look();
  assert.deepEqual(w.oneByOne, ['bazarr', 'sonarr', 'radarr', 'qbittorrent']);
});

test("a binds' apply whose start failed is tried again half an hour after the engines' host last went silent, once nobody watches and the engines are ready, with no day of quiet asked", async () => {
  const { s, w, waits, clock, make } = world();
  const stage = make();
  stage.upgrade();
  // The first try, at T0: the host stalls during the start, which fails; the engines then run again with the short form.
  await stage.tick();
  w.watching = false;
  w.failStart = START_FAILED;
  await waits.look();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'failed');
  w.failStart = null;
  w.watching = true;
  // The stall of the start ended four minutes after it, and another one an hour later (the old rule waited a day for each).
  s.set('host.silent', [{ since: iso(T0 - 9 * 60_000), until: iso(T0 + 4 * 60_000) }, { since: iso(T0 + H), until: iso(T0 + H + 3 * 60_000) }]);
  clock.t = T0 + H + 20 * 60_000;
  await stage.tick();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'failed', 'twenty minutes after the last silent stretch: not yet');
  clock.t = T0 + H + 34 * 60_000;
  await stage.tick();
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'waiting for no viewing', 'half an hour after it: the try is asked, hours before a day');
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.tries, 2);
  await waits.look();
  assert.equal(w.starts, 1, 'somebody watches: nothing restarts');
  // The host stalls while the try waits for no viewing: the step waits half an hour more, the wait not taken.
  s.set('host.silent', [{ since: iso(clock.t - 3 * 60_000), until: iso(clock.t) }]);
  w.watching = false;
  await waits.look();
  assert.equal(w.starts, 1, 'a silent stretch right before: nothing restarts');
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'waiting for no viewing');
  assert.match(placementStageLines(s.get, {}, clock.t)[0].state, /waiting for no viewing, and for the engines' host to answer for 30 minutes \(at the earliest /);
  // The engines not ready (a start of their own under way): no restart either.
  clock.t += 31 * 60_000;
  w.phase = 'starting';
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 1, 'the engines not ready: nothing restarts');
  w.phase = 'ready';
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 2);
  assert.deepEqual(w.oneByOne, ['bazarr', 'sonarr', 'radarr', 'qbittorrent']);
  assert.equal(s.get<BindsRecord>(BINDS_KEY)?.phase, 'done');
});

test("a long-form start that failed, with the short form back and a try left, is a plain line with the next try's time; marked while the engines are not back, and once no try is left", async () => {
  const { s, w, waits, clock, make } = world();
  const stage = make();
  stage.upgrade();
  await stage.tick();
  w.watching = false;
  w.failStart = START_FAILED;
  await waits.look();
  w.phase = 'error';
  s.set('host.silent', [{ since: iso(T0 - 9 * 60_000), until: iso(T0 + 60_000) }]);
  const line = () => placementStageLines(s.get, {}, clock.t)[0];
  // The engines have not come back yet: the short form is not in place.
  await stage.tick();
  assert.match(line().broken.join(' | '), /a library bind in HostConfig\.Binds or missing: the engines did not start with the long form \(vpn_connect_failed\)/);
  // The engines' start with the short form went through.
  w.phase = 'ready';
  clock.t = T0 + 30 * 60_000;
  await stage.tick();
  assert.deepEqual(line().broken, []);
  assert.match(line().state, /binds: tried once, the engines' host stalled \(the engines did not start with the long form \(vpn_connect_failed\)\); the engines run with the short form; next try at 2026-12-01T20:31Z at the earliest, once the engines' host has answered for 30 minutes and nobody watches/);
  assert.match(placementStageSection(s.get, {}), /\nBinds: tried once, the engines' host stalled/);
  // No try left: the lead decides, and it is marked.
  s.set(BINDS_KEY, { ...s.get<BindsRecord>(BINDS_KEY)!, tries: 3 });
  assert.match(line().broken.join(' | '), /a library bind in HostConfig\.Binds or missing: .*no try left/);
});

test('every failed long-form start uses up a try, whatever its cause: three tries in all, then no try left', async () => {
  const { s, w, waits, clock, make } = world();
  const stage = make();
  stage.upgrade();
  w.failStart = START_FAILED;
  for (let n = 1; n <= 3; n++) {
    await stage.tick();
    w.watching = false;
    await waits.look();
    assert.deepEqual([s.get<BindsRecord>(BINDS_KEY)?.phase, s.get<BindsRecord>(BINDS_KEY)?.tries ?? 1], ['failed', n]);
    await stage.tick();
    clock.t += 24 * H + 60_000;
  }
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 3, 'no fourth try');
  assert.match(placementStageLines(s.get, {}, clock.t)[0].broken.join(' | '), /no try left: the lead decides/);
});

/** Stage (a) as it ends on the owner's Mac: the disk on with its films' client open, both link probes passed. */
function provenA(o: { migrateAuto?: () => void } = {}) {
  const passed = { phase: 'passed' };
  const r = enabled({ links: () => ({ ask: () => 'already', of: (d: string) => (d === 'main' || d === 'birch' ? passed : null), run: async () => 'passed', resumeAtStart: () => {} }), canary: { look: async () => {} }, ...o });
  r.s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  r.s.set('placement.links', { main: passed, birch: passed });
  Object.assign(r.disks[1], { downloads: 'on', parked: { since: T0, why: 'films-only', open: ['radarr'] } });
  return r;
}

test("stage (b) starts once stage (a) is proven, without waiting for Main's play-start baseline, and only once nobody watches", async () => {
  let migrated = 0;
  const { s, w, waits, stage, disks } = provenA({ migrateAuto: () => void migrated++ });
  await stage.tick();
  assert.equal(s.get('placement.stageB'), null, 'stage (a) not proven yet');
  assert.match(placementStageSection(s.get, { libraryDisks: disks as never }), /Stage \(b\): waits for stage \(a\) proven\n/);
  // Proven, and Main's baseline still collecting (5 of 20 starts): stage (b) does not wait for it.
  s.set('placement.clean', { provenAt: T0 });
  assert.equal(s.get('baselines'), null);
  await stage.tick();
  assert.equal(s.get<{ phase: string }>('placement.stageB')?.phase, 'waiting for no viewing');
  assert.equal(s.get<{ stage: string }>(STAGE_KEY)?.stage, 'a', 'nothing changes while somebody watches');
  assert.equal(w.starts, 0);
  w.watching = false;
  await waits.look();
  assert.equal(s.get<{ stage: string; by: string }>(STAGE_KEY)?.stage, 'b');
  assert.equal(s.get<{ by: string }>(STAGE_KEY)?.by, 'proofs');
  assert.equal(disks[1].parked, null, "both of the disk's clients open");
  assert.equal(w.starts, 1, 'one set-up of the engines');
  assert.equal(migrated, 1);
  assert.equal(s.get<{ phase: string }>('placement.stageB')?.phase, 'done');
  assert.deepEqual(placementStageLines(s.get, { libraryDisks: disks as never }, T0)[0].broken, []);
  // Never again.
  await stage.tick();
  await waits.look();
  assert.equal(w.starts, 1);
});

test("stage (b) opens at the first moment nobody watches after both link probes passed and the canary was imported as a link, with no clean days and no baseline", async () => {
  const clock = { t: T0 };
  const passed = { phase: 'passed' };
  const r = enabled({ now: () => clock.t, links: () => ({ ask: () => 'already', of: () => passed, run: async () => 'passed', resumeAtStart: () => {} }), canary: { look: async () => {} } });
  r.s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  r.s.set('placement.links', { main: passed, birch: passed });
  Object.assign(r.disks[1], { downloads: 'on', parked: { since: T0, why: 'films-only', open: ['radarr'] } });
  r.s.set('placement.qbitMounts', ['birch']);
  // Imported as a copy: no proof, nothing opens.
  r.s.set('placement.canary', { phase: 'imported', n: 1, slug: 'birch', movieId: 5, title: 'Paper Lantern', oldPath: '/data/Movies/P', newPath: '/disks/birch/Movies/P', since: T0, imported: { at: T0, file: 'f', links: 1, result: 'copied' } });
  await r.stage.tick();
  assert.equal(r.s.get('placement.stageB'), null, 'a copy proves nothing');
  // Imported as a link: the same look proves stage (a) and saves stage (b)'s intent; it opens once nobody watches.
  r.s.set('placement.canary', { phase: 'imported', n: 1, slug: 'birch', movieId: 5, title: 'Paper Lantern', oldPath: '/data/Movies/P', newPath: '/disks/birch/Movies/P', since: T0, imported: { at: T0, file: 'f', links: 2, result: 'linked' } });
  clock.t = T0 + 50;
  await r.stage.tick();
  assert.equal(r.s.get<{ provenAt?: number }>('placement.clean')?.provenAt, T0 + 50);
  assert.equal(r.s.get<{ phase: string }>('placement.stageB')?.phase, 'waiting for no viewing');
  r.w.watching = false;
  await r.waits.look();
  assert.equal(r.s.get<{ stage: string }>(STAGE_KEY)?.stage, 'b');
  assert.equal(r.s.get<{ phase: string }>('placement.stageB')?.phase, 'done', "the disk's clients read back open");
});

test('stage (b) never starts with the kill switch on, nor before the link probes passed', async () => {
  const off = provenA();
  off.s.set('placement.clean', { provenAt: T0 });
  off.w.settings.diskDownloads = false;
  await off.stage.tick();
  assert.equal(off.s.get('placement.stageB'), null);
  const early = provenA();
  early.s.set('placement.clean', { provenAt: T0 });
  early.s.set('placement.links', { main: { phase: 'passed' } });
  Object.assign(early.disks[1], { parked: { since: T0, why: 'link-proof' } });
  await early.stage.tick();
  assert.equal(early.s.get('placement.stageB'), null);
});

test("a stage (b) whose clients do not open closes the disk to new titles and is marked; one cut by a restart is read, nothing restarts", async () => {
  const bad = provenA();
  // The set-up reads the clients still parked (an engine kept the old tag).
  Object.assign(bad, {});
  bad.s.set('placement.clean', { provenAt: T0 });
  await bad.stage.tick();
  bad.disks[1].parked = { since: T0, why: 'films-only' };
  bad.s.set('placement.stageB', { slug: 'birch', phase: 'applying', since: T0 });
  bad.s.set('placement.diskSetup', { at: T0 + 5, disks: { birch: { folders: 'made', categories: 'set', clients: { sonarr: 'parked', radarr: 'open' } } }, leftovers: [] });
  await bad.stage.tick();
  assert.equal(bad.s.get<{ phase: string }>('placement.stageB')?.phase, 'failed');
  assert.equal(bad.disks[1].downloads, 'closed');
  assert.equal(bad.w.starts, 0, 'a cut step is read, nothing restarts');
  assert.match(placementStageLines(bad.s.get, { libraryDisks: bad.disks as never }, T0)[0].broken.join(), /stage \(b\) did not open disk 3's clients: the clients read parked\/open/);
});

test('State now says the titles homed per disk and, for the disk that takes new titles, how far the gate toward stage (c) is; its play starts are said, not waited for', () => {
  const s = store({
    'placement.stageB': { slug: 'birch', phase: 'done', since: T0 },
    'placement.log': [
      { at: T0 + 1, disk: 'birch' },
      { at: T0 + 2, disk: 'birch' },
      { at: T0 + 3, disk: 'main' },
    ],
  });
  const disks = [{ slug: 'fast-ssd', root: '/Volumes/Fast SSD/CineHarbor' }, { slug: 'birch', root: '/Volumes/Birch/CineHarbor', downloads: 'on', parked: null }] as never;
  const starts = { disks: [{ disk: 'birch', n: 6, medianMs: 3000, worstMs: 9000 }], baseline: { stored: { medianMs: 2000, worstMs: 6000 } } };
  const l = stageBGateLine(s.get, disks, starts, { rows: [{ lib_disk: 'birch', result: 'linked', at: T0 + 5 }] }, T0 + DAY_MS / 2)!;
  assert.equal(l.machine, 'Placement per disk');
  assert.match(l.detail!, /homed in 7 days: disk 3 2, Main 1/);
  assert.match(l.detail!, /disk 3: gate to the next hard disk not yet \(titles homed 2 of 3; imports linked 1 of 3; clean 0.5 of 1 day\)/);
  assert.deepEqual(l.broken, []);
  // Three titles homed and linked, a clean day: met, even with play starts slower than Main's (said beside it).
  s.set('placement.log', Array.from({ length: 3 }, (_, i) => ({ at: T0 + i + 1, disk: 'birch' })));
  const rows = Array.from({ length: 3 }, (_, i) => ({ lib_disk: 'birch', result: 'linked', at: T0 + i + 1 }));
  const slow = { ...starts, disks: [{ disk: 'birch', n: 6, medianMs: 4500, worstMs: 9000 }] };
  const met = stageBGateLine(s.get, disks, slow, { rows }, T0 + DAY_MS)!.detail!;
  assert.match(met, /disk 3: gate to the next hard disk met/);
  assert.match(met, /disk 3 play starts: 6, median 4.5 s, worst 9.0 s \(Main's baseline 2.0 s, worst 6.0 s\) \(said, not waited for\)/);
  // Before stage (b): no line.
  assert.equal(stageBGateLine(store().get, disks, starts, { rows }, T0), null);
});

test("a stage (b) whose clients did not open is tried again a day later, three times in all, then marked for the lead", async () => {
  const clock = { t: T0 };
  const r = enabled({ now: () => clock.t, links: () => ({ ask: () => 'already', of: () => ({ phase: 'passed' }), run: async () => 'passed', resumeAtStart: () => {} }), canary: { look: async () => {} } });
  r.s.set('placement.enable', { slug: 'birch', phase: 'done', since: T0 });
  r.s.set('placement.links', { main: { phase: 'passed' }, birch: { phase: 'passed' } });
  r.s.set(STAGE_KEY, { stage: 'b', since: T0, by: 'proofs' });
  Object.assign(r.disks[1], { downloads: 'closed', parked: null });
  r.s.set('placement.stageB', { slug: 'birch', phase: 'failed', since: T0, why: 'the clients read parked/open', tries: 1 });
  r.w.watching = false;
  await r.stage.tick();
  await r.waits.look();
  assert.equal(r.w.starts, 0, 'not before a day');
  for (let n = 2; n <= 3; n++) {
    clock.t += DAY_MS + 1;
    // The set-up reads the shows' client still parked each time.
    const real = r.disks[1];
    await r.stage.tick();
    await r.waits.look();
    assert.equal(real.downloads, 'on', 'opened again for the try');
    r.s.set('placement.diskSetup', { at: clock.t + 1, disks: { birch: { folders: 'made', categories: 'set', clients: { sonarr: 'parked', radarr: 'open' } } }, leftovers: [] });
    r.s.set('placement.stageB', { ...r.s.get<object>('placement.stageB')!, phase: 'applying', since: clock.t });
    await r.stage.tick();
    const rec = r.s.get<{ phase: string; tries: number }>('placement.stageB')!;
    assert.deepEqual([rec.phase, rec.tries], ['failed', n]);
    assert.equal(r.disks[1].downloads, 'closed');
  }
  const starts = r.w.starts;
  clock.t += 2 * DAY_MS;
  await r.stage.tick();
  await r.waits.look();
  assert.equal(r.w.starts, starts, 'no fourth try');
  assert.match(placementStageLines(r.s.get, { libraryDisks: r.disks as never }, clock.t)[0].broken.join(), /no try left: the lead decides/);
});

test('a hand pick lands on another disk only once stage (b) is done there', async () => {
  const { diskTakesTitlesNow } = await import('../src/system/placementstage.ts');
  const disk = { slug: 'birch', downloads: 'on' as const, parked: null };
  assert.equal(diskTakesTitlesNow(disk, { slug: 'birch', phase: 'done', since: 1 }, true), true);
  assert.equal(diskTakesTitlesNow({ ...disk, downloads: 'closed' as const }, { slug: 'birch', phase: 'done', since: 1 }, true), true);
  assert.equal(diskTakesTitlesNow(disk, { slug: 'birch', phase: 'failed', since: 1 }, true), false);
  assert.equal(diskTakesTitlesNow(disk, { slug: 'birch', phase: 'applying', since: 1 }, true), false);
  assert.equal(diskTakesTitlesNow(disk, null, true), false);
  assert.equal(diskTakesTitlesNow(disk, { slug: 'birch', phase: 'done', since: 1 }, false), false, 'the kill switch');
  assert.equal(diskTakesTitlesNow({ ...disk, parked: { since: 1, why: 'draining' } } as never, { slug: 'birch', phase: 'done', since: 1 }, true), false);
});
