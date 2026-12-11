import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOLD, hostCaused, HostSwitch, hostLine, LEAVE_KEY, LEAVE_SOON_MS, LEAVE_TRIES, OTHER_KEY, SWITCH_KEY, type HostSwitchRecord, type SwitchMac } from '../src/stack/hostswitch.ts';
import { leaveItem } from '../src/system/health.ts';
import { CHOICE_KEY, chosenHostId, hostChoice, type HostId } from '../src/stack/hosts.ts';
import { HostRestart, type HostMac } from '../src/stack/hostrestart.ts';

// The engines' host switched (since 10 December 2026: only from OrbStack to Docker Desktop, begun by Core itself on a Mac
// still on OrbStack). The rule that never breaks: never both hosts with CineHarbor's containers at once. The Mac's side
// is made up here: no osascript, open, ps or docker is run.

const START = Date.UTC(2026, 11, 1, 12, 0, 0);
const NAMES: Record<HostId, string> = { orbstack: 'OrbStack', 'docker-desktop': 'Docker' };
const ENGINES = ['cineharbor-gluetun', 'cineharbor-qbittorrent', 'cineharbor-sonarr', 'cineharbor-radarr', 'cineharbor-cloudflared'];

type HostFake = { installed: boolean; pids: number[] | null; docker: boolean; running: Set<string>; all: Set<string>; quits: boolean; opensDocker: boolean; os: string };

function world() {
  const host = (o: Partial<HostFake>): HostFake => ({ installed: true, pids: [], docker: false, running: new Set(), all: new Set(), quits: true, opensDocker: true, os: '', ...o });
  const w = {
    now: START,
    mono: 0,
    store: new Map<string, unknown>(),
    calls: [] as string[],
    logs: [] as string[],
    sent: [] as string[],
    holds: [] as string[],
    phase: 'ready',
    /** A start of the engines runs until this time (by the clock that stops while the Mac sleeps). */
    applyingUntil: -1,
    applying: () => w.mono < w.applyingUntil,
    listedWhileApplying: false,
    /** Known to hold none of CineHarbor's containers (cleared by Core, nothing started there since). */
    clean: { orbstack: false, 'docker-desktop': false } as Record<HostId, boolean>,
    error: null as string | null,
    /** Docker refuses to stop or remove a container (`rmWorks` false). The engines' start that a release begins ends well at once. */
    upEnds: true,
    /** The start's error when it does not end well (the default: Docker's own, which a change of host can cause). */
    upError: 'docker_start_timeout',
    rmWorks: true,
    killEnds: true,
    updating: false,
    restarting: false,
    disksAway: false,
    /** Titles moving between disks (an engine moves them), and Organize scanning, identifying or applying. */
    itemMoves: false,
    organizing: false,
    /** Core's uptime (s), and whether somebody watches (or did in the last half hour). */
    uptime: 3_600,
    watching: false,
    hosts: {
      orbstack: host({ pids: [11, 12], docker: true, running: new Set(ENGINES), all: new Set([...ENGINES, 'cineharbor-helper']), os: 'OrbStack' }),
      'docker-desktop': host({ os: 'Docker Desktop' }),
    } as Record<HostId, HostFake>,
    /** Seen at each open: what every host looked like at that moment. */
    atOpen: [] as { host: HostId; others: { host: HostId; pids: number; running: number }[]; chosen: HostId; phase: string }[],
    onCall: (_c: string) => {},
    /** A program that never ends (Core ends while it runs). */
    hangOn: null as RegExp | null,
    /** What else runs in OrbStack: containers that are not CineHarbor's, and its own Linux machines (null: not known). */
    others: new Set<string>(),
    machines: 0 as number | null,
  };
  w.hosts.orbstack.running.add('cineharbor-helper');
  const state = { get: <T>(k: string) => (w.store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void w.store.set(k, structuredClone(v)) };
  hostChoice.store = state;
  const byName = (n: string): HostId => (n === 'OrbStack' || /OrbStack/.test(n) ? 'orbstack' : 'docker-desktop');
  const call = (c: string) => {
    w.calls.push(c);
    w.onCall(c);
  };
  const mac: SwitchMac = {
    installed: (h) => w.hosts[h].installed,
    run: async (cmd, args) => {
      call(`${cmd} ${args.join(' ')}`);
      if (w.hangOn?.test(`${cmd} ${args.join(' ')}`)) return new Promise<string>(() => {});
      w.now += 1_000;
      w.mono += 1_000;
      if (cmd === 'osascript') {
        const h = w.hosts[byName(/quit app "(.*)"/.exec(args[1])![1])];
        if (h.quits) {
          h.pids = h.pids && [];
          h.docker = false;
          h.running.clear();
        }
      }
      if (cmd === 'open') {
        const id = byName(args.join(' '));
        const h = w.hosts[id];
        w.atOpen.push({
          host: id,
          others: (Object.keys(w.hosts) as HostId[]).filter((x) => x !== id).map((x) => ({ host: x, pids: w.hosts[x].pids?.length ?? -1, running: w.hosts[x].running.size })),
          chosen: chosenHostId(),
          phase: (w.store.get(SWITCH_KEY) as HostSwitchRecord | undefined)?.phase ?? 'none',
        });
        h.pids = [21, 22];
        if (h.opensDocker) {
          h.docker = true;
          // Their rule is "unless stopped": whatever is still there comes back when the app opens.
          for (const c of h.all) h.running.add(c);
        }
      }
      return '';
    },
    pids: async (h) => (w.hosts[h].pids ? [...w.hosts[h].pids!] : null),
    kill: (pids, sig) => {
      call(`kill ${sig} ${pids.join(',')}`);
      if (w.killEnds) for (const h of Object.values(w.hosts)) h.pids = h.pids && h.pids.filter((p) => !pids.includes(p));
    },
    docker: async (id, args) => {
      call(`docker@${id} ${args.join(' ')}`);
      const h = w.hosts[id];
      if (!h.docker) throw new Error('Cannot connect to the Docker daemon');
      if (args[0] === 'ps' && w.applying()) w.listedWhileApplying = true;
      if (args[0] === 'compose' && args.includes('up')) {
        h.running.add('cineharbor-cloudflared');
        h.all.add('cineharbor-cloudflared');
        return '';
      }
      if (args.includes('down')) {
        for (const c of ENGINES) {
          h.running.delete(c);
          h.all.delete(c);
        }
        return '';
      }
      // Every container with its compose project (CineHarbor's own are in the project "cineharbor"; a site's helper has none).
      if (args[0] === 'ps' && args.some((a) => a.includes('com.docker.compose.project'))) return [...[...h.all].map((n) => `${n}\t${n === 'cineharbor-helper' ? '' : 'cineharbor'}`), ...(id === 'orbstack' ? [...w.others].map((n) => `${n}\t`) : [])].join('\n');
      if (args[0] === 'ps') return [...(args.includes('-a') ? h.all : h.running)].join('\n');
      if (args[0] === 'stop') {
        if (!w.rmWorks) throw new Error('stop failed');
        h.running.delete(args.at(-1)!);
        return '';
      }
      if (args[0] === 'rm') {
        if (!w.rmWorks) throw new Error('rm failed');
        h.running.delete(args.at(-1)!);
        h.all.delete(args.at(-1)!);
        return '';
      }
      if (args[0] === 'info') return h.os;
      return '';
    },
    dockerAnswers: async (h) => w.hosts[h].docker,
    composeThere: () => true,
    composeServices: () => ['gluetun', 'qbittorrent', 'sonarr', 'radarr', 'cloudflared'],
    knownClear: (h) => w.clean[h],
    noteCleared: (h) => void (w.clean[h] = true),
    orbMachines: async () => {
      call('orbctl list');
      return w.machines;
    },
    sleep: async (ms) => void ((w.now += ms), (w.mono += ms)),
  };
  const make = () => {
    const s = new HostSwitch({
      state,
      stack: {
        hold: async (r) => {
          call(`hold ${r}`);
          w.holds = [...new Set([...w.holds, r])];
          // The engines' own stop on the chosen host (compose stop: the tunnel stays).
          const h = w.hosts[chosenHostId()];
          if (h.docker) for (const c of ENGINES) if (c !== 'cineharbor-cloudflared') h.running.delete(c);
          w.phase = 'idle';
        },
        release: async (r) => {
          call(`release ${r}`);
          w.holds = w.holds.filter((x) => x !== r);
          if (w.holds.length) return;
          const h = w.hosts[chosenHostId()];
          if (w.upEnds && h.docker) {
            for (const c of ENGINES) {
              h.running.add(c);
              h.all.add(c);
            }
            w.phase = 'ready';
          } else {
            w.phase = 'error';
            w.error = w.upError;
          }
        },
        holds: () => w.holds,
        applying: () => w.applying(),
        phaseNow: () => w.phase,
        errorNow: () => w.error,
        disksAway: () => w.disksAway,
      },
      updating: () => w.updating,
      hostRestarting: () => w.restarting,
      itemMoves: () => w.itemMoves,
      organizing: () => w.organizing,
      setupComplete: () => true,
      nobodyWatching: () => !w.watching,
      uptimeS: () => w.uptime,
      log: (m) => void w.logs.push(m),
      notify: (t) => void w.sent.push(t.en),
      onMac: true,
      now: () => w.now,
      mono: () => w.mono,
    });
    (s as unknown as { mac: SwitchMac }).mac = mac;
    return s;
  };
  let s = make();
  const flight = () => (s as unknown as { flight: Promise<void> | null }).flight;
  return {
    w,
    s: () => s,
    rec: () => w.store.get(SWITCH_KEY) as HostSwitchRecord,
    /** One look of the move off OrbStack (every minute on a Mac). */
    leave: () => s.leaveTick(),
    ended: async () => {
      while (flight()) await flight();
    },
    restartCore: () => {
      s = make();
      return s;
    },
  };
}

test('a switch removes every container of CineHarbor from the old host and quits it before the new host is opened; the choice is saved before the open', async () => {
  const x = world();
  const r = x.s().switchTo('docker-desktop');
  assert.equal(r.ok, true);
  assert.equal(x.rec().phase, 'stopping', 'saved before the first step');
  await x.ended();
  const { w } = x;
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.equal(w.store.get(CHOICE_KEY), 'docker-desktop');
  // Never both: at the open of Docker Desktop, OrbStack had no process and ran no container of CineHarbor's.
  assert.equal(w.atOpen.length, 1);
  assert.deepEqual(w.atOpen[0], { host: 'docker-desktop', others: [{ host: 'orbstack', pids: 0, running: 0 }], chosen: 'docker-desktop', phase: 'starting' });
  // Removed, not only stopped (each app opens by itself at login): a site's helper too, after saying goodbye.
  assert.deepEqual([...w.hosts.orbstack.all], []);
  const order = (c: RegExp) => w.calls.findIndex((x) => c.test(x));
  const last = (c: RegExp) => w.calls.findLastIndex((x) => c.test(x));
  assert.ok(order(/^hold host_switch/) < order(/^docker@orbstack rm -f/));
  assert.ok(order(/^docker@orbstack stop -t 5 cineharbor-helper/) < order(/^docker@orbstack rm -f cineharbor-helper/));
  // Remote access is the last thing taken down on the old host, and the first thing up on the new one.
  assert.equal(last(/^docker@orbstack rm -f/), order(/^docker@orbstack rm -f cineharbor-cloudflared/));
  assert.ok(order(/^docker@orbstack rm -f cineharbor-cloudflared/) < order(/^osascript -e quit app "OrbStack"/));
  assert.ok(order(/^osascript -e quit app "OrbStack"/) < order(/^open /));
  assert.ok(order(/^docker@docker-desktop compose .* up -d --no-deps cloudflared/) > order(/^open /));
  assert.ok(order(/^docker@docker-desktop compose .* up -d --no-deps cloudflared/) < order(/^release host_switch/));
  // The engines run on the new host only.
  assert.deepEqual([...w.hosts['docker-desktop'].running].sort(), [...ENGINES].sort());
  assert.equal(w.holds.length, 0);
  assert.match(w.sent.at(-1)!, /moved to Docker Desktop/);
});

test('the new host is not opened while a container of CineHarbor still runs on the old one: the engines start again there', async () => {
  const x = world();
  x.w.rmWorks = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(x.rec().why, 'old_host_not_cleared');
  assert.equal(x.w.atOpen.length, 0, 'Docker Desktop never opened');
  assert.ok(!x.w.calls.some((c) => c.startsWith('osascript')), 'OrbStack not quit either');
  assert.equal(chosenHostId(), 'orbstack');
  assert.deepEqual(x.w.holds, [], 'the hold let go: the engines start again on OrbStack');
  assert.match(x.rec().steps.join('\n'), /still running on OrbStack: helper/);
});

test('a list of the old host\'s containers that does not come back is not read as "none left": the new host is not opened', async () => {
  const x = world();
  // Docker answers the down, then every list fails.
  x.w.onCall = (c) => {
    if (c.startsWith('docker@orbstack ps')) x.w.hosts.orbstack.docker = false;
  };
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(x.w.atOpen.length, 0);
  assert.equal(chosenHostId(), 'orbstack');
});

test('the new host is not opened while the old app does not quit, even after TERM and KILL', async () => {
  const x = world();
  x.w.hosts.orbstack.quits = false;
  x.w.killEnds = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(x.rec().why, 'old_host_not_quit');
  assert.ok(x.w.calls.includes('kill SIGTERM 11,12') && x.w.calls.includes('kill SIGKILL 11,12'), x.w.calls.join('\n'));
  assert.equal(x.w.atOpen.length, 0);
  assert.equal(chosenHostId(), 'orbstack');
  assert.deepEqual(x.w.holds, []);
});

test('a list of processes that cannot be read is not "quit": the new host is not opened', async () => {
  const x = world();
  x.w.hosts.orbstack.quits = false;
  x.w.hosts.orbstack.pids = null;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(x.w.atOpen.length, 0);
});

test('a new host whose docker never answered and that is known to hold nothing of CineHarbor\'s: it is quit, the choice goes back, and only then the old host opens', async () => {
  const x = world();
  // Opened once on the Mac (the watch found it empty), then its terms not accepted this time: its docker never answers.
  x.w.clean['docker-desktop'] = true;
  x.w.hosts['docker-desktop'].opensDocker = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  const rec = x.rec();
  assert.equal(rec.outcome, 'rolled_back', rec.steps.join('\n'));
  assert.equal(rec.failedAt, 'starting');
  assert.match(rec.why!, /did not answer within 10 minutes.*terms/);
  assert.equal(chosenHostId(), 'orbstack');
  // Docker Desktop was asked to open again every 90 s meanwhile, then quit before OrbStack opened.
  const opens = x.w.atOpen.filter((o) => o.host === 'docker-desktop').length;
  assert.ok(opens >= 6, `asked again (${opens})`);
  const back = x.w.atOpen.find((o) => o.host === 'orbstack')!;
  assert.deepEqual(back.others, [{ host: 'docker-desktop', pids: 0, running: 0 }]);
  assert.equal(back.chosen, 'orbstack');
  assert.deepEqual(x.w.holds, []);
  assert.deepEqual([...x.w.hosts.orbstack.running].sort(), [...ENGINES].sort(), 'the engines run on OrbStack again');
  assert.match(x.w.sent.at(-1)!, /went back to OrbStack/);
});

test('a new host whose docker is silent and that may hold CineHarbor\'s containers is revived and cleared before going back; still silent, the old host is never opened beside it', async () => {
  // Not known clear (nothing says what is on it): held, OrbStack never opened.
  const x = world();
  x.w.hosts['docker-desktop'].opensDocker = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed', x.rec().steps.join('\n'));
  assert.ok(x.rec().retry);
  assert.ok(!x.w.atOpen.some((o) => o.host === 'orbstack'), 'OrbStack never opened');
  assert.deepEqual(x.w.holds, [HOLD]);
  // Docker Desktop answered during the switch (the engines were made there), then fell silent: the same.
  const y = world();
  y.w.clean['docker-desktop'] = true;
  y.w.onCall = (c) => {
    if (c === 'release host_switch') {
      y.w.upEnds = false;
      y.w.hosts['docker-desktop'].docker = false;
      y.w.hosts['docker-desktop'].opensDocker = false;
    }
  };
  y.s().switchTo('docker-desktop');
  await y.ended();
  assert.equal(y.rec().outcome, 'failed', y.rec().steps.join('\n'));
  assert.ok(!y.w.atOpen.some((o) => o.host === 'orbstack'));
  // Silent for a moment only: it is quit hard, opened again, answers, is cleared and quit, and then OrbStack opens.
  const z = world();
  let silenced = false;
  z.w.onCall = (c) => {
    if (c === 'release host_switch') {
      z.w.upEnds = false;
      z.w.hosts['docker-desktop'].docker = false;
      silenced = true;
    }
  };
  z.s().switchTo('docker-desktop');
  await z.ended();
  assert.ok(silenced);
  assert.equal(z.rec().outcome, 'rolled_back', z.rec().steps.join('\n'));
  const dd = z.w.atOpen.filter((o) => o.host === 'docker-desktop').length;
  assert.ok(dd >= 2, 'Docker Desktop opened again to be cleared');
  assert.deepEqual([...z.w.hosts['docker-desktop'].all], []);
  assert.deepEqual(z.w.atOpen.find((o) => o.host === 'orbstack')!.others, [{ host: 'docker-desktop', pids: 0, running: 0 }]);
});

test('engines that do not come up on the new host: everything is removed from it and goes back to the old one', async () => {
  const x = world();
  // Docker answers on Docker Desktop, the engines' start fails there (and only there).
  let n = 0;
  x.w.onCall = (c) => {
    if (c === 'release host_switch') x.w.upEnds = ++n > 1;
  };
  x.s().switchTo('docker-desktop');
  await x.ended();
  const rec = x.rec();
  assert.equal(rec.outcome, 'rolled_back', rec.steps.join('\n'));
  assert.equal(rec.failedAt, 'up');
  assert.equal(chosenHostId(), 'orbstack');
  const back = x.w.atOpen.find((o) => o.host === 'orbstack')!;
  assert.deepEqual(back.others, [{ host: 'docker-desktop', pids: 0, running: 0 }]);
  assert.equal(x.w.phase, 'ready');
});

test('a docker on the new socket that says it is the other host is refused, and everything goes back', async () => {
  const x = world();
  x.w.hosts['docker-desktop'].os = 'OrbStack';
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'rolled_back');
  assert.match(x.rec().why!, /says it is OrbStack/);
  assert.ok(!x.w.calls.includes('release host_switch') || x.w.calls.indexOf('release host_switch') > x.w.calls.findIndex((c) => /quit app "Docker"/.test(c)), 'the engines were not started on it');
});

test('a restart of Core in the middle carries the switch on from its saved phase, and the engines stay held meanwhile', async () => {
  const x = world();
  // Core ends while OrbStack is being asked to quit: that run never goes on.
  x.w.hangOn = /quit app "OrbStack"/;
  x.s().switchTo('docker-desktop');
  while (!x.w.calls.some((c) => /quit app "OrbStack"/.test(c))) await new Promise((r) => setImmediate(r));
  assert.equal(x.rec().phase, 'quitting');
  assert.deepEqual(x.w.holds, [HOLD], 'held, in the holds file the next Core reads');
  x.w.hangOn = null;
  const s2 = x.restartCore();
  s2.resume();
  await x.ended();
  const rec = x.rec();
  assert.equal(rec.outcome, 'switched', rec.steps.join('\n'));
  assert.ok(rec.resumed);
  assert.match(rec.steps.join('\n'), /carried on after a restart of Core \(it was at "quitting"\)/);
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.deepEqual(x.w.atOpen.map((o) => o.others[0].pids), [0]);
});

test('carried on at "starting" after a restart of Core, the choice is saved again and the new host opened once more', async () => {
  const x = world();
  x.w.hosts.orbstack = { ...x.w.hosts.orbstack, pids: [], docker: false, running: new Set(), all: new Set() };
  x.w.holds = [HOLD];
  x.w.store.set(SWITCH_KEY, { from: 'orbstack', to: 'docker-desktop', phase: 'starting', at: START - 60_000, phaseAt: START - 30_000, steps: [] } satisfies HostSwitchRecord);
  x.s().resume();
  await x.ended();
  assert.equal(x.rec().outcome, 'switched');
  assert.equal(chosenHostId(), 'docker-desktop');
});

test('one switch at a time: a second begin joins the one on its way', async () => {
  const x = world();
  const first = x.s().switchTo('docker-desktop', true);
  const again = x.s().switchTo('docker-desktop');
  assert.deepEqual(again.ok && again.joined, true);
  assert.equal(x.s().leaving()?.state, 'moving');
  await x.leave();
  await x.ended();
  assert.equal(first.ok, true);
  assert.equal(x.w.calls.filter((c) => c === 'hold host_switch').length, 1, 'one run only');
});

test('a switch is not begun while Stop everything, a library move, a disk disconnect or erase, an update or a restart of the host is under way, and says why', () => {
  const cases: [string, (w: ReturnType<typeof world>['w']) => void, string][] = [
    ['Stop everything', (w) => w.store.set('quiet.all', { phase: 'waiting' }), 'stop_everything'],
    ['a library move', (w) => w.store.set('migrate', { phase: 'copying' }), 'library_move'],
    ['a library switch', (w) => w.store.set('migrate', { phase: 'done', engineHold: true }), 'library_move'],
    ['a disk disconnect', (w) => w.store.set('disks.disconnected', { slug: 'x' }), 'disk_disconnect'],
    ['a disk erase', (w) => w.store.set('disks.erase', { phase: 'erasing', startedAt: START }), 'disk_erase'],
    ['an update', (w) => void (w.updating = true), 'update'],
    ['a restart of the host', (w) => void (w.restarting = true), 'host_restart'],
    ['a hold of another owner', (w) => void (w.holds = ['disk_disconnected:x']), 'held'],
    ['a library disk away', (w) => void (w.disksAway = true), 'disk_away'],
    ['Docker Desktop not installed', (w) => void (w.hosts['docker-desktop'].installed = false), 'not_installed'],
  ];
  for (const [what, set, code] of cases) {
    const x = world();
    set(x.w);
    const r = x.s().switchTo('docker-desktop');
    assert.equal(r.ok, false, what);
    assert.equal(!r.ok && r.refused, code, what);
    assert.equal(x.w.store.get(SWITCH_KEY), undefined, `${what}: nothing saved`);
    assert.deepEqual(x.w.calls, [], `${what}: nothing done`);
  }
  const x = world();
  x.w.store.set(CHOICE_KEY, 'docker-desktop');
  const same = x.s().switchTo('docker-desktop');
  assert.equal(!same.ok && same.refused, 'already');
});

test('the watch removes CineHarbor\'s containers found running on the host that is not chosen, and quits it', async () => {
  const x = world();
  // Docker Desktop chosen and running the engines; OrbStack opened by hand at login with an old copy running.
  x.w.store.set(CHOICE_KEY, 'docker-desktop');
  x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], pids: [31], docker: true, running: new Set(ENGINES), all: new Set(ENGINES) };
  await x.s().watchOther();
  const look = x.w.store.get(OTHER_KEY) as { ours: string[]; removedAt?: number; running: boolean };
  assert.ok(look.removedAt, JSON.stringify(look));
  assert.equal(look.running, false);
  assert.deepEqual([...x.w.hosts.orbstack.all], []);
  assert.deepEqual(x.w.hosts.orbstack.pids, []);
  assert.deepEqual([...x.w.hosts['docker-desktop'].running].sort(), [...ENGINES].sort(), "the chosen host's engines are not touched");
  assert.ok(!x.w.calls.some((c) => c.startsWith('docker@docker-desktop') && !/ps/.test(c)), x.w.calls.join('\n'));
  assert.equal(x.w.store.get(SWITCH_KEY), undefined, 'the watch stores no switch');
  // Nothing of CineHarbor's there: nothing is quit.
  const y = world();
  y.w.store.set(CHOICE_KEY, 'docker-desktop');
  y.w.hosts.orbstack.running.clear();
  await y.s().watchOther();
  assert.ok(!y.w.calls.some((c) => c.startsWith('osascript')));
  assert.equal((y.w.store.get(OTHER_KEY) as { running: boolean }).running, true);
});

test("State now's line says the chosen host and the switch's phase, and marks containers on the host that is not chosen, a phase past its limit, and a hold nobody owns", () => {
  const store = new Map<string, unknown>();
  const get = <T>(k: string) => (store.get(k) ?? null) as T | null;
  assert.equal(hostLine(get, START).state, 'OrbStack chosen');
  assert.deepEqual(hostLine(get, START).broken, []);
  store.set(CHOICE_KEY, 'docker-desktop');
  store.set(SWITCH_KEY, { from: 'orbstack', to: 'docker-desktop', phase: 'starting', at: START - 20 * 60_000, phaseAt: START - 15 * 60_000, steps: ['+1 s x'] });
  const l = hostLine(get, START);
  assert.match(l.state, /Docker Desktop chosen; switching from OrbStack to Docker Desktop, step "starting" since 11:45 UTC/);
  assert.match(l.broken.join(), /at "starting" for over 12 minutes/);
  store.set(SWITCH_KEY, { from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'switched', at: START, phaseAt: START, steps: [] });
  store.set(OTHER_KEY, { at: START, host: 'orbstack', installed: true, running: true, ours: ['qbittorrent'] });
  assert.match(hostLine(get, START).broken.join(), /run on OrbStack, which is not the chosen host \(qbittorrent\)/);
  store.set(OTHER_KEY, { at: START, host: 'orbstack', installed: true, running: false, ours: ['qbittorrent'], removedAt: START });
  assert.deepEqual(hostLine(get, START).broken, []);
  assert.match(hostLine(get, START, [HOLD]).broken.join(), /held for a switch/);
});

test("Core's own restart of the host restarts the chosen one: with Docker Desktop chosen it quits and opens Docker, never OrbStack", async () => {
  const store = new Map<string, unknown>([[CHOICE_KEY, 'docker-desktop']]);
  const state = { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void store.set(k, structuredClone(v)) };
  hostChoice.store = state;
  let now = START;
  let mono = 0;
  const calls: string[] = [];
  let pids: number[] = [5];
  let up = false;
  const mac: HostMac = {
    app: () => '/Applications/Docker.app',
    orbctl: () => null,
    run: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'osascript') pids = [];
      if (cmd === 'open') ((pids = [6]), (up = true));
      return '';
    },
    pids: async () => pids,
    vmLeft: async () => 0,
    kill: () => {},
    dockerAnswers: async () => up,
    sleep: async (ms) => void ((now += ms), (mono += ms)),
    snapshot: async () => ({ lines: [], hang: [] }),
  };
  const r = new HostRestart({
    said: () => ({ state: 'silent', since: START - 6 * 60_000 }),
    stack: { disksAway: () => false, containersKnownStopped: () => false, openingHost: () => false, holds: () => [], applying: () => false, phaseNow: () => 'ready', apply: () => {} },
    state,
    updating: () => false,
    setupComplete: () => true,
    log: () => {},
    now: () => now,
    mono: () => mono,
  });
  (r as unknown as { mac: HostMac }).mac = mac;
  r.tick();
  await (r as unknown as { flight: Promise<void> }).flight;
  assert.ok(calls.includes('osascript -e quit app "Docker"'), calls.join('\n'));
  assert.ok(!calls.some((c) => /OrbStack/.test(c)));
  // And none while a switch is on its way: it owns both hosts.
  store.set('host.restart', []);
  store.set(SWITCH_KEY, { from: 'docker-desktop', to: 'orbstack', phase: 'quitting', at: now, phaseAt: now, steps: [] });
  calls.length = 0;
  now += 60 * 60_000;
  const r2 = new HostRestart({
    said: () => ({ state: 'silent', since: now - 6 * 60_000 }),
    stack: { disksAway: () => false, containersKnownStopped: () => false, openingHost: () => false, holds: () => [], applying: () => false, phaseNow: () => 'ready', apply: () => {} },
    state,
    updating: () => false,
    setupComplete: () => true,
    log: () => {},
    now: () => now,
    mono: () => mono,
  });
  (r2 as unknown as { mac: HostMac }).mac = mac;
  assert.equal(r2.prospect(), 'host_switch');
  r2.tick();
  assert.deepEqual(calls, []);
});

test("an old host whose docker does not answer is quit hard, opened again and cleared before the new host opens: its containers would come back at its next open", async () => {
  const x = world();
  // OrbStack frozen (why the owner switches): docker silent, the engines still there.
  x.w.hosts.orbstack.docker = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.deepEqual([...x.w.hosts.orbstack.all], [], 'nothing of CineHarbor\'s left on OrbStack');
  assert.deepEqual(x.w.atOpen.map((o) => o.host), ['orbstack', 'docker-desktop'], 'OrbStack opened again first, then Docker Desktop');
  assert.deepEqual(x.w.atOpen[1].others, [{ host: 'orbstack', pids: 0, running: 0 }]);
});

test('an old host that still does not answer after it was opened again: nothing is switched, and the engines start again there', async () => {
  const x = world();
  x.w.hosts.orbstack.docker = false;
  x.w.hosts.orbstack.opensDocker = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(x.rec().why, 'old_host_not_answering');
  assert.ok(!x.w.atOpen.some((o) => o.host === 'docker-desktop'), 'Docker Desktop never opened');
  assert.equal(chosenHostId(), 'orbstack');
  assert.deepEqual(x.w.holds, []);
});

test("a roll-back from the engines' start waits for that start to end before it lists the new host's containers", async () => {
  const x = world();
  // The start on Docker Desktop fails; when the switch takes its hold again, a start is still pulling images there.
  x.w.onCall = (c) => {
    if (c === 'release host_switch') x.w.upEnds = false;
    if (c === 'hold host_switch' && x.rec()?.phase === 'rolling_back') x.w.applyingUntil = x.w.mono + 4 * 60_000;
  };
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'rolled_back', x.rec().steps.join('\n'));
  assert.equal(x.w.listedWhileApplying, false, 'never listed while a start ran');
  // A start that never ends within its limit: the new host is not counted as cleared.
  const y = world();
  y.w.onCall = (c) => {
    if (c === 'release host_switch') y.w.upEnds = false;
    if (c === 'hold host_switch' && y.rec()?.phase === 'rolling_back') y.w.applyingUntil = Number.MAX_SAFE_INTEGER;
  };
  y.s().switchTo('docker-desktop');
  await y.ended();
  assert.equal(y.rec().outcome, 'failed');
  assert.ok(!y.w.atOpen.some((o) => o.host === 'orbstack'), 'OrbStack not opened beside it');
  assert.equal(y.w.listedWhileApplying, false);
});

test('a roll-back brings remote access up first on the old host, before the other engines', async () => {
  const x = world();
  x.w.clean['docker-desktop'] = true;
  x.w.hosts['docker-desktop'].opensDocker = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  assert.equal(x.rec().outcome, 'rolled_back');
  const i = x.w.calls.findLastIndex((c) => /^docker@orbstack compose .* up -d --no-deps cloudflared/.test(c));
  assert.ok(i >= 0 && i < x.w.calls.lastIndexOf('release host_switch'), x.w.calls.join('\n'));
});

test('a switch that ends with the engines held never leaves them so for good: each try revives and clears the host it was going to, then finishes the roll-back, remote access first; 10 minutes apart, then every hour', async () => {
  const x = world();
  // The engines fail on Docker Desktop, and Docker Desktop cannot be quit: Core cannot go back beside it.
  x.w.onCall = (c) => {
    if (c === 'release host_switch') x.w.upEnds = false;
  };
  x.w.hosts['docker-desktop'].quits = false;
  x.w.killEnds = false;
  x.s().switchTo('docker-desktop');
  await x.ended();
  const r = x.rec();
  assert.equal(r.outcome, 'failed');
  assert.deepEqual(x.w.holds, [HOLD]);
  assert.ok(r.retry && r.retry.tries === 0);
  const line = hostLine(<T>(k: string) => (x.w.store.get(k) ?? null) as T | null, x.w.now, x.w.holds);
  assert.match(line.broken.join(), /held after a switch that failed: trying again/);
  // Docker Desktop's docker does not answer now, and it still cannot be quit: each try is said, 10 minutes apart, then
  // an hour apart, and OrbStack is never opened beside it.
  x.w.hosts['docker-desktop'].docker = false;
  x.w.hosts['docker-desktop'].opensDocker = false;
  const gaps: number[] = [];
  let at = x.rec().retry!.nextAt;
  for (let i = 0; i < 8; i++) {
    x.w.now = at;
    await x.s().retryTick();
    gaps.push(Math.round((x.rec().retry!.nextAt - at) / 60_000));
    at = x.rec().retry!.nextAt;
  }
  assert.equal(x.rec().retry!.tries, 8);
  assert.ok(gaps.slice(0, 5).every((g) => g >= 10 && g < 30) && gaps.slice(6).every((g) => g >= 60), gaps.join(','));
  assert.ok(!x.w.atOpen.some((o) => o.host === 'orbstack'), 'OrbStack never opened beside it');
  assert.deepEqual(x.w.holds, [HOLD]);
  // It can be quit and answers again: cleared, quit, the choice back to OrbStack, remote access there first, the hold let go.
  x.w.hosts['docker-desktop'].opensDocker = true;
  x.w.hosts['docker-desktop'].quits = true;
  x.w.killEnds = true;
  x.w.now = at;
  await x.s().retryTick();
  assert.ok(x.rec().retry!.recoveredAt, x.rec().steps.slice(-8).join('\n'));
  assert.equal(x.rec().outcome, 'rolled_back');
  assert.equal(chosenHostId(), 'orbstack');
  assert.deepEqual(x.w.holds, []);
  assert.deepEqual([...x.w.hosts['docker-desktop'].all], []);
  assert.deepEqual(x.w.atOpen.find((o) => o.host === 'orbstack')!.others, [{ host: 'docker-desktop', pids: 0, running: 0 }]);
  const up = x.w.calls.findLastIndex((c) => /^docker@orbstack compose .* up -d --no-deps cloudflared/.test(c));
  assert.ok(up >= 0 && up < x.w.calls.lastIndexOf('release host_switch'));
  assert.deepEqual(hostLine(<T>(k: string) => (x.w.store.get(k) ?? null) as T | null, x.w.now, x.w.holds).broken, []);
});

test('a host the watch finds open, answering, with none of CineHarbor\'s containers at all is known clear; a clear by the switch says so too', async () => {
  const x = world();
  x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], pids: [31], docker: true };
  await x.s().watchOther();
  assert.equal(x.w.clean['docker-desktop'], true);
  const y = world();
  y.s().switchTo('docker-desktop');
  await y.ended();
  assert.equal(y.w.clean.orbstack, true, 'OrbStack cleared by the switch');
});

test("the processes of Docker Desktop's app leave out Core's own docker commands and the docker programs inside it, which a quit would kill and never see end", async () => {
  const { pidsInside } = await import('../src/stack/hostrestart.ts');
  const DD = '/Applications/Docker.app';
  const self = 4242;
  const ps = [
    `  301     1 ${DD}/Contents/MacOS/com.docker.backend`,
    `  302   301 ${DD}/Contents/MacOS/com.docker.virtualization --kernel x`,
    `  303 ${self} ${DD}/Contents/Resources/bin/docker compose -f /x/compose.json ps`,
    `  304   303 ${DD}/Contents/Resources/cli-plugins/docker-compose compose -f /x/compose.json ps`,
    `  305   999 ${DD}/Contents/Resources/bin/docker-credential-desktop get`,
    `  306 ${self} ${DD}/Contents/MacOS/something-core-started`,
  ].join('\n');
  assert.deepEqual(pidsInside(ps, [DD], self, true), [301, 302]);
});

test('the watch looks once as Core starts, and a host that is not chosen, open, with a silent docker is marked: its containers may run there', async () => {
  const x = world();
  x.w.store.set(CHOICE_KEY, 'docker-desktop');
  x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], pids: [31], docker: true };
  x.w.hosts.orbstack.docker = false;
  const stop = x.s().start();
  try {
    await (x.s() as unknown as { watchFlight: Promise<void> | null }).watchFlight;
    const look = x.w.store.get(OTHER_KEY) as { running: boolean; ours: null };
    assert.equal(look.running, true);
    assert.equal(look.ours, null);
    assert.match(hostLine(<T>(k: string) => (x.w.store.get(k) ?? null) as T | null, x.w.now).broken.join(), /OrbStack is open and its docker does not answer/);
  } finally {
    stop();
  }
});

test('an update does not install while the engines\' host is being switched: its restart would cut the switch in the middle', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Updater } = await import('../src/updater/updater.ts');
  const store = new Map<string, unknown>();
  const s = { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void store.set(k, v) };
  const u = new Updater(s as never, fs.mkdtempSync(path.join(os.tmpdir(), 'ch-upd-hs-'))) as unknown as { busyReason: () => string | null };
  assert.equal(u.busyReason(), null);
  store.set(SWITCH_KEY, { from: 'orbstack', to: 'docker-desktop', phase: 'quitting', at: START, phaseAt: START, steps: [] });
  assert.equal(u.busyReason(), 'host_switch_running');
  store.set(SWITCH_KEY, { from: 'orbstack', to: 'docker-desktop', phase: 'done', outcome: 'switched', at: START, phaseAt: START, steps: [] });
  assert.equal(u.busyReason(), null);
});

test("the host that is not chosen is said as a look, not an event: \"closed at 20:46\" read as if something was closed then (1 December 2026)", () => {
  const store = new Map<string, unknown>([
    ['host.engine', 'docker-desktop'],
    [OTHER_KEY, { at: Date.parse('2026-12-01T20:46:00Z'), host: 'orbstack', installed: true, running: false, ours: [] }],
  ]);
  const get = <T,>(k: string) => (store.has(k) ? (store.get(k) as T) : null);
  const s = hostLine(get, Date.parse('2026-12-01T20:48:00Z')).state;
  assert.match(s, /OrbStack: not open \(last looked at 20:46 UTC\)/);
  assert.doesNotMatch(s, /closed at/);
  store.set(OTHER_KEY, { at: Date.parse('2026-12-01T20:46:00Z'), host: 'orbstack', installed: true, running: true, ours: [] });
  assert.match(hostLine(get, Date.parse('2026-12-01T20:48:00Z')).state, /OrbStack: open \(last looked at 20:46 UTC\)/);
});

// ---------- The move off OrbStack (10 December 2026: the owner removed OrbStack; other Macs may still run on it) ----------

test("a Mac still on OrbStack moves to Docker Desktop by itself once Docker Desktop is there and nobody watches; not in Core's first minutes", async () => {
  const x = world();
  // Nothing saved: an install from before, read as OrbStack. Docker Desktop installed, closed, known to hold nothing.
  assert.equal(chosenHostId(), 'orbstack');
  x.w.clean['docker-desktop'] = true;
  x.w.uptime = 60;
  await x.leave();
  assert.deepEqual(x.s().leaving(), { state: 'waiting', why: 'just_started' });
  assert.deepEqual(x.w.calls, [], 'nothing is done in the first minutes after a start');
  x.w.uptime = 600;
  await x.leave();
  await x.ended();
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.equal(x.rec().auto, true);
  assert.equal(chosenHostId(), 'docker-desktop');
  // Never both: when Docker Desktop opened, OrbStack was quit and ran nothing of CineHarbor's.
  const open = x.w.atOpen.find((o) => o.host === 'docker-desktop')!;
  assert.deepEqual(open.others, [{ host: 'orbstack', pids: 0, running: 0 }]);
  assert.deepEqual([...x.w.hosts['docker-desktop'].running].sort(), [...ENGINES].sort());
  assert.equal(x.s().leaving(), null, 'nothing more to move');
  assert.deepEqual(x.w.sent, ['✅ The download engines moved to Docker Desktop.']);
  // Done: the next looks do nothing.
  const calls = x.w.calls.length;
  await x.leave();
  assert.equal(x.w.calls.length, calls);
});

test('a Mac still on OrbStack with no Docker Desktop keeps running its engines on OrbStack, untouched, and Home says to install Docker Desktop', async () => {
  const x = world();
  x.w.store.set(CHOICE_KEY, 'orbstack'); // saved by an older version: read as it was
  x.w.hosts['docker-desktop'].installed = false;
  await x.leave();
  assert.deepEqual(x.w.calls, [], 'no hold, no quit, no open');
  assert.deepEqual([...x.w.hosts.orbstack.running].sort(), [...ENGINES, 'cineharbor-helper'].sort());
  assert.equal(x.w.store.get(SWITCH_KEY), undefined);
  const l = x.s().leaving();
  assert.deepEqual(l, { state: 'install' });
  assert.deepEqual(leaveItem(l), { id: 'hostMove', level: 'warn', params: { state: 'install', from: 'OrbStack', to: 'Docker Desktop' } });
  assert.match(hostLine((k) => (x.w.store.get(k) ?? null) as never, x.w.now, [], l).state, /^OrbStack chosen; the move to Docker Desktop waits for Docker Desktop to be installed on this Mac \(the engines keep running on OrbStack\)/);
  // Docker Desktop installed by its owner, and opened once: the move happens by itself.
  x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], installed: true, pids: [41], docker: true };
  await x.leave();
  await x.ended();
  assert.equal(x.rec().outcome, 'switched');
  assert.equal(chosenHostId(), 'docker-desktop');
});

test('the move off OrbStack waits while somebody watches, a library copy runs, the engines are held for something else or an update installs, and says why', async () => {
  const cases: [string, (w: ReturnType<typeof world>['w']) => void, string][] = [
    ['somebody watching', (w) => void (w.watching = true), 'viewing'],
    ['a library copy', (w) => w.store.set('migrate', { phase: 'copying' }), 'library_move'],
    ['Stop everything', (w) => w.store.set('quiet.all', { phase: 'stopped' }), 'stop_everything'],
    ['a hold of another owner', (w) => void (w.holds = ['quiet_all']), 'held'],
    ['an update', (w) => void (w.updating = true), 'update'],
    ['a library disk away', (w) => void (w.disksAway = true), 'disk_away'],
  ];
  for (const [what, set, why] of cases) {
    const x = world();
    x.w.clean['docker-desktop'] = true;
    set(x.w);
    await x.leave();
    assert.deepEqual(x.s().leaving(), { state: 'waiting', why }, what);
    assert.deepEqual(x.w.calls, [], `${what}: nothing done`);
    assert.equal(x.w.store.get(SWITCH_KEY), undefined, `${what}: nothing saved`);
    assert.deepEqual(leaveItem(x.s().leaving()), { id: 'hostMove', level: 'info', params: { state: 'waiting', from: 'OrbStack', to: 'Docker Desktop' } }, what);
  }
});

test('Docker Desktop installed but never opened on the Mac (its terms not accepted): nothing is stopped, Home asks to open it once, and the move begins once it answers', async () => {
  const x = world();
  x.w.hosts['docker-desktop'].opensDocker = false;
  await x.leave();
  assert.deepEqual(x.s().leaving(), { state: 'waiting', why: 'not_open' });
  assert.deepEqual(x.w.calls, [], 'the engines keep running on OrbStack: a try now could leave them stopped for good');
  assert.equal(x.w.store.get(SWITCH_KEY), undefined);
  assert.deepEqual(leaveItem(x.s().leaving()), { id: 'hostMove', level: 'warn', params: { state: 'open', from: 'OrbStack', to: 'Docker Desktop' } });
  // Its owner opens it and accepts its terms: the next ask (5 minutes apart) finds it answering.
  x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], opensDocker: true, docker: true, pids: [41] };
  await x.leave();
  assert.equal(x.w.store.get(SWITCH_KEY), undefined, 'asked at most every 5 minutes');
  x.w.mono += 5 * 60_000;
  await x.leave();
  await x.ended();
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
});

const NAMES_PARAMS = { from: 'OrbStack', to: 'Docker Desktop' };
const getOf = (x: ReturnType<typeof world>) => <T>(k: string) => (x.w.store.get(k) ?? null) as T | null;
const later = (x: ReturnType<typeof world>, ms: number) => void ((x.w.now += ms), (x.w.mono += ms));
const ddOpen = (x: ReturnType<typeof world>) => void (x.w.hosts['docker-desktop'] = { ...x.w.hosts['docker-desktop'], docker: true, pids: [41] });

test('after two automatic tries that went back, CineHarbor stops trying by itself: Home keeps a warning and State now marks it, and only a tap while Docker Desktop answers tries once more', async () => {
  const x = world();
  // Docker Desktop open and answering; the engines do not come up there (its docker gives up: the host's doing).
  ddOpen(x);
  x.w.upEnds = false;
  await x.leave();
  await x.ended();
  const first = x.rec();
  assert.equal(first.outcome, 'rolled_back', first.steps.join('\n'));
  assert.equal(chosenHostId(), 'orbstack');
  assert.ok(x.w.calls.includes('open -a OrbStack'), 'OrbStack opened again, its engines started there');
  assert.equal((x.w.store.get(LEAVE_KEY) as { tries: number }).tries, 1);
  const back = x.s().leaving()!;
  assert.deepEqual([back.state, back.why, back.nextAt], ['waiting', 'later', first.endedAt! + LEAVE_SOON_MS]);
  assert.deepEqual(leaveItem(back), { id: 'hostMove', level: 'warn', params: { state: 'waiting', back: 1, ...NAMES_PARAMS } });
  // The second try needs Docker Desktop answering now: the mark of the roll-back's own clear, which never runs out, is not enough.
  assert.equal(x.w.clean['docker-desktop'], true);
  later(x, 3 * 24 * 3_600_000);
  await x.leave();
  assert.equal(x.rec().at, first.at, 'Docker Desktop not answering: no second try, however long after');
  // Within the hour after the first, nothing begins even with it answering.
  const y = world();
  ddOpen(y);
  y.w.upEnds = false;
  await y.leave();
  await y.ended();
  const yFirst = y.rec();
  ddOpen(y);
  later(y, 30 * 60_000);
  await y.leave();
  assert.equal(y.rec().at, yFirst.at);
  // Opened on the Mac: the next ask finds it answering, and the second try begins; it goes back too.
  ddOpen(x);
  later(x, 5 * 60_000);
  await x.leave();
  await x.ended();
  const second = x.rec();
  assert.notEqual(second.at, first.at);
  assert.equal(second.outcome, 'rolled_back');
  assert.equal(LEAVE_TRIES, 2);
  // Twice: no more automatic tries, whatever Docker Desktop does, for days.
  for (let i = 0; i < 4; i++) {
    ddOpen(x);
    later(x, 24 * 3_600_000);
    await x.leave();
  }
  assert.equal(x.rec().at, second.at);
  const l = x.s().leaving()!;
  assert.equal(l.state, 'stopped');
  assert.deepEqual(leaveItem(l), { id: 'hostMove', level: 'warn', params: { state: 'stopped', ...NAMES_PARAMS } });
  assert.match(hostLine(getOf(x), x.w.now, [], l).broken.join(), /did not work twice: CineHarbor does not try again by itself/);
  // A tap while Docker Desktop does not answer: refused, nothing begins.
  x.w.hosts['docker-desktop'].docker = false;
  assert.deepEqual(await x.s().moveNow(), { ok: false, error: 'not_answering' });
  assert.equal(x.rec().at, second.at);
  // Opened on the Mac, a tap: one more try, which works this time.
  ddOpen(x);
  x.w.upEnds = true;
  assert.deepEqual(await x.s().moveNow(), { ok: true, begun: true });
  await x.ended();
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.equal(x.s().leaving(), null);
});

test('engines left held by a failed move stay stopped (never back to OrbStack beside Docker Desktop): Home says so and what to do on the Mac, Telegram says it again each day, and the next try counts from when they came back', async () => {
  const x = world();
  // Docker Desktop answers, the engines fail there, and Docker Desktop cannot be quit: going back would put both at work.
  ddOpen(x);
  x.w.upEnds = false;
  x.w.hosts['docker-desktop'].quits = false;
  x.w.killEnds = false;
  await x.leave();
  await x.ended();
  assert.ok(x.rec().retry, x.rec().steps.join('\n'));
  assert.deepEqual(x.w.holds, [HOLD]);
  // Said as it is, at once (the choice is still Docker Desktop until the first try): not "they went back".
  const held = x.s().leaving()!;
  assert.equal(held.state, 'held');
  assert.deepEqual(leaveItem(held), { id: 'hostMove', level: 'warn', params: { state: 'held', ...NAMES_PARAMS } });
  assert.match(x.w.sent.at(-1)!, /download engines are stopped.*On the Mac: quit Docker Desktop, or restart the Mac/);
  // Each day it is still held, Telegram says so once more (not at every try), and OrbStack is never opened.
  const told = x.w.sent.length;
  let at = x.rec().retry!.nextAt;
  while (at < x.rec().endedAt! + 25 * 3_600_000) {
    x.w.now = at;
    await x.s().retryTick();
    at = x.rec().retry!.nextAt;
  }
  assert.equal(x.w.sent.length, told + 1, x.w.sent.join('\n'));
  assert.match(x.w.sent.at(-1)!, /still stopped/);
  assert.ok(!x.w.atOpen.some((o) => o.host === 'orbstack'));
  assert.equal(x.s().leaving()!.state, 'held');
  // Quit on the Mac at last: the next try finishes the roll-back, and the next move counts from then.
  x.w.hosts['docker-desktop'].quits = true;
  x.w.killEnds = true;
  x.w.now = at;
  await x.s().retryTick();
  const r = x.rec();
  assert.ok(r.retry!.recoveredAt, r.steps.slice(-6).join('\n'));
  const l = x.s().leaving()!;
  assert.deepEqual([l.state, l.why, l.nextAt], ['waiting', 'later', r.retry!.recoveredAt! + LEAVE_SOON_MS]);
  assert.ok(r.retry!.recoveredAt! > r.endedAt! + 24 * 3_600_000);
});

test('an error of the engines that a change of host cannot cause (the VPN refused, an image download that failed) does not send them back: they stay on Docker Desktop and try again there', async () => {
  for (const error of ['vpn_connect_failed', 'compose up failed (1): Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout']) {
    const x = world();
    x.w.clean['docker-desktop'] = true;
    x.w.upEnds = false;
    x.w.upError = error;
    await x.leave();
    await x.ended();
    assert.equal(x.rec().outcome, 'switched', `${error}\n${x.rec().steps.join('\n')}`);
    assert.equal(chosenHostId(), 'docker-desktop');
    assert.ok(!x.w.atOpen.some((o) => o.host === 'orbstack'), error);
    assert.equal((x.w.store.get(LEAVE_KEY) as { tries: number }).tries, 1);
  }
  // A start still on its way at the limit (the first download of the images, slow), with Docker Desktop answering: not the host's doing either.
  const y = world();
  y.w.clean['docker-desktop'] = true;
  y.w.onCall = (c) => {
    if (c === 'release host_switch') y.w.applyingUntil = y.w.mono + 10 * 3_600_000;
  };
  await y.leave();
  await y.ended();
  assert.equal(y.rec().outcome, 'switched', y.rec().steps.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
  // What a change of host can cause still sends them back.
  for (const e of ['docker_start_timeout', 'host_not_chosen: OrbStack answers where Docker Desktop was asked', 'compose up failed (1): Error response from daemon: Mounts denied: The path /Volumes/Media is not shared from the host', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'])
    assert.equal(hostCaused(e), true, e);
  for (const e of ['vpn_connect_failed', 'vpn_missing_key', 'library_disk_missing: Media', 'library_not_set', 'compose pull failed (1): toomanyrequests: You have reached your pull rate limit'])
    assert.equal(hostCaused(e), false, e);
});

test('OrbStack running anything besides CineHarbor (other containers, its own Linux machines, or not known): the move does not begin by itself; Home asks for one tap, and the move begins after it', async () => {
  const cases: [string, (w: ReturnType<typeof world>['w']) => void][] = [
    ['another container', (w) => void w.others.add('postgres')],
    ['a Linux machine', (w) => void (w.machines = 1)],
    ['its machines not known', (w) => void (w.machines = null)],
    ['its docker silent', (w) => void (w.hosts.orbstack.docker = false)],
  ];
  for (const [what, set] of cases) {
    const x = world();
    x.w.clean['docker-desktop'] = true;
    set(x.w);
    await x.leave();
    assert.equal(x.w.store.get(SWITCH_KEY), undefined, what);
    assert.ok(!x.w.calls.some((c) => /^(hold|osascript|open|kill)/.test(c)), `${what}: ${x.w.calls.join(' | ')}`);
    const l = x.s().leaving()!;
    assert.equal(l.state, 'approve', what);
    assert.deepEqual(leaveItem(l), { id: 'hostMove', level: 'warn', params: { state: 'approve', ...NAMES_PARAMS } }, what);
    assert.match(hostLine(getOf(x), x.w.now, [], l).state, /waits for the owner's approval/, what);
    // Still so a minute later: no move by itself.
    later(x, 60_000);
    await x.leave();
    assert.equal(x.w.store.get(SWITCH_KEY), undefined, what);
    // The tap: the move begins at the next look.
    assert.deepEqual(await x.s().moveNow(), { ok: true }, what);
    await x.leave();
    await x.ended();
    assert.equal(x.rec().outcome, 'switched', `${what}\n${x.rec().steps.join('\n')}`);
  }
  // Only CineHarbor's own (a site's helper included) and no machine: it moves by itself, as asked right before.
  const y = world();
  y.w.clean['docker-desktop'] = true;
  await y.leave();
  await y.ended();
  assert.equal(y.rec().outcome, 'switched');
  assert.ok(y.w.calls.indexOf('orbctl list') >= 0 && y.w.calls.indexOf('orbctl list') < y.w.calls.indexOf('hold host_switch'), y.w.calls.join('\n'));
});

test('the move off OrbStack waits while titles move between disks or Organize works, as Stop everything does', async () => {
  const cases: [string, (w: ReturnType<typeof world>['w']) => void, string][] = [
    ['titles moving between disks', (w) => void (w.itemMoves = true), 'item_moves'],
    ['Organize at work', (w) => void (w.organizing = true), 'organize'],
  ];
  for (const [what, set, why] of cases) {
    const x = world();
    x.w.clean['docker-desktop'] = true;
    set(x.w);
    await x.leave();
    assert.deepEqual(x.s().leaving(), { state: 'waiting', why }, what);
    assert.deepEqual(x.w.calls, [], what);
    assert.equal(x.s().switchTo('docker-desktop').ok, false, what);
  }
});

test("a Mac whose OrbStack app is gone and whose Docker Desktop was never opened: Core opens Docker Desktop itself, and Home says to accept its terms on the Mac", async () => {
  const x = world();
  x.w.hosts.orbstack = { ...x.w.hosts.orbstack, installed: false, pids: [], docker: false, running: new Set(), all: new Set() };
  x.w.hosts['docker-desktop'].opensDocker = false;
  await x.leave();
  await x.ended();
  assert.ok(x.w.atOpen.some((o) => o.host === 'docker-desktop'), x.w.calls.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.deepEqual(x.w.holds, []);
  // The engines' start waits for Docker Desktop's docker (its terms, on the Mac's screen).
  const l = x.s().leaving()!;
  assert.equal(l.state, 'terms');
  assert.deepEqual(leaveItem(l), { id: 'hostMove', level: 'warn', params: { state: 'terms', ...NAMES_PARAMS } });
  // Accepted: the engines run, and nothing more is said.
  x.w.phase = 'ready';
  x.w.error = null;
  assert.equal(x.s().leaving(), null);
});

test("a Mac whose OrbStack app is gone moves to Docker Desktop without asking OrbStack to quit or to open", async () => {
  const x = world();
  x.w.clean['docker-desktop'] = true;
  x.w.hosts.orbstack = { ...x.w.hosts.orbstack, installed: false, pids: [], docker: false, running: new Set(), all: new Set() };
  await x.leave();
  await x.ended();
  assert.equal(x.rec().outcome, 'switched', x.rec().steps.join('\n'));
  assert.equal(chosenHostId(), 'docker-desktop');
  assert.ok(!x.w.calls.some((c) => /OrbStack/.test(c)), x.w.calls.join('\n'));
  assert.ok(x.rec().steps.some((l) => /OrbStack is not on this Mac/.test(l)));
});

test('with OrbStack gone and Docker Desktop not answering, the engines stay with Docker Desktop: there is nothing to go back to', async () => {
  const x = world();
  x.w.clean['docker-desktop'] = true;
  x.w.hosts.orbstack = { ...x.w.hosts.orbstack, installed: false, pids: [], docker: false, running: new Set(), all: new Set() };
  x.w.hosts['docker-desktop'].opensDocker = false;
  await x.leave();
  await x.ended();
  assert.equal(x.rec().outcome, 'failed');
  assert.equal(chosenHostId(), 'docker-desktop', 'its own start opens it and tries again by itself');
  assert.deepEqual(x.w.holds, [], 'the hold is let go');
  assert.ok(!x.w.calls.some((c) => /OrbStack/.test(c)), x.w.calls.join('\n'));
  // Its start waits for Docker Desktop's docker: Home says to look at the Mac (its terms, the first time).
  assert.equal(x.s().leaving()!.state, 'terms');
});

test('a Mac on Docker Desktop is never moved and Home says nothing about it; the switch only ever goes to Docker Desktop', async () => {
  const x = world();
  x.w.store.set(CHOICE_KEY, 'docker-desktop');
  await x.leave();
  assert.equal(x.s().leaving(), null);
  assert.equal(leaveItem(x.s().leaving()), null);
  assert.deepEqual(x.w.calls, []);
  // Not on a Mac: nothing either.
  assert.equal(new HostSwitch({ state: { get: () => null, set: () => {} }, stack: {} as never, updating: () => false, hostRestarting: () => false, setupComplete: () => true, log: () => {}, onMac: false }).leaving(), null);
});
