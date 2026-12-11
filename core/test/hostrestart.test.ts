import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_LIMIT_MS, CAP, COOLDOWN_MS, HostRestart, KEY, maskHang, pidsInside, restartItem, restartLines, type HostMac, type Restart } from '../src/stack/hostrestart.ts';
import { stateNow } from '../src/system/statenow.ts';
import type { HostSaid } from '../src/system/hostsilent.ts';
import { chosenHostId, HOSTS } from '../src/stack/hosts.ts';

// The engines' host (OrbStack) restarted by Core: after 5 minutes in which it did not answer Core's own looks, at most
// once in 30 minutes and 3 times in 6 hours, never while something holds the engines on purpose. The Mac's side is
// made up here: no osascript, open, ps or docker is ever run.

const START = Date.UTC(2026, 10, 18, 10, 0, 0);
const min = 60_000;
const APP = '/Applications/OrbStack.app';

function world(o: { stored?: Restart[] } = {}) {
  const w = {
    now: START,
    /** The clock that stops while the Mac sleeps (the waits' limits go by it). */
    mono: 0,
    said: { state: 'answers' } as HostSaid,
    holds: [] as string[],
    applying: false,
    phase: 'ready',
    updating: false,
    store: new Map<string, unknown>(o.stored ? [[KEY, o.stored]] : []),
    calls: [] as string[],
    logs: [] as string[],
    sent: [] as string[],
    applied: 0,
    /** The engines' start that `apply` begins ends well at once (false: it never ends). */
    applyEnds: true,
    /** The app's processes now (null: `ps` could not be read). */
    pids: [] as number[] | null,
    /** What the processes do when asked to quit, on TERM, on KILL. */
    quitEnds: true,
    termEnds: true,
    killEnds: true,
    /** Docker answers from this time on (null: never). */
    dockerAt: 0 as number | null,
    orbctl: true,
    /** What `orbctl start` says when it refuses (after OrbStack's own 90 s); null: it starts. */
    startRefusal: null as string | null,
    /** A library disk is not at its place. */
    disksAway: false,
    /** The engines that bind the library disks are known stopped by Core's own stop. */
    knownStopped: false,
    /** The engines' start is opening OrbStack itself right now. */
    opening: false,
    /** Processes of the Mac's own virtual machine service still there after the forced stop. */
    vm: 0 as number | null,
    /** Asked at each look at docker. */
    onDocker: () => {},
    /** Run inside a fake program, to see what is stored at that moment. */
    onRun: (_cmd: string, _args: string[]) => {},
    snapshotHook: () => {},
  };
  const state = { get: <T>(k: string) => (w.store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void w.store.set(k, structuredClone(v)) };
  const mac: HostMac = {
    app: () => APP,
    orbctl: (app) => (w.orbctl ? `${app}/Contents/MacOS/xbin/orbctl` : null),
    run: async (cmd, args) => {
      w.calls.push(`${cmd.split('/').pop()} ${args.join(' ')}`);
      w.onRun(cmd, args);
      if (args[0] === 'start' && w.startRefusal != null) {
        w.now += 90_000;
        w.mono += 90_000;
        throw Object.assign(new Error('Command failed: orbctl start'), { code: 1, stdout: '', stderr: w.startRefusal });
      }
      w.now += 1_000;
      w.mono += 1_000;
      if (w.quitEnds && (args[0] === 'stop' || cmd === 'osascript')) w.pids = w.pids && [];
      if (cmd === 'open' || args[0] === 'start') w.pids = w.pids && [101, 102];
      return '';
    },
    pids: async () => (w.pids ? [...w.pids] : null),
    vmLeft: async () => w.vm,
    kill: (pids, signal) => {
      w.calls.push(`kill ${signal} ${pids.join(',')}`);
      if ((signal === 'SIGTERM' && w.termEnds) || (signal === 'SIGKILL' && w.killEnds)) w.pids = w.pids && w.pids.filter((p) => !pids.includes(p));
    },
    dockerAnswers: async () => (w.onDocker(), w.dockerAt != null && w.now >= w.dockerAt),
    sleep: async (ms) => void ((w.now += ms), (w.mono += ms)),
    snapshot: async () => {
      w.snapshotHook();
      return { lines: ['load average 9.0 8.0 7.0 (8 processors)', 'swap used: 3.00G of 4.00G', 'memory free: 12%', "the host's own log: 2 line(s) about a hang in its last 64 KB"], hang: ['vmgr: sampling stacks due to VM hang'] };
    },
  };
  const make = () => {
    const r = new HostRestart({
      said: () => w.said,
      stack: { disksAway: () => w.disksAway, containersKnownStopped: () => w.knownStopped, openingHost: () => w.opening, holds: () => w.holds, applying: () => w.applying, phaseNow: () => w.phase, apply: () => void (w.applied++, w.calls.push('apply'), w.applyEnds && ((w.applying = false), (w.phase = 'ready'))) },
      state,
      updating: () => w.updating,
      setupComplete: () => true,
      log: (m) => void w.logs.push(m),
      notify: (t) => void w.sent.push(t.en),
      playing: () => 'nobody watching',
      now: () => w.now,
      mono: () => w.mono,
    });
    (r as unknown as { mac: HostMac }).mac = mac;
    return r;
  };
  let h = make();
  const flight = () => (h as unknown as { flight: Promise<void> | null }).flight;
  return {
    w,
    h: () => h,
    runs: () => (w.store.get(KEY) as Restart[] | undefined) ?? [],
    /** A tick, and the restart it began, to its end. */
    tick: async () => {
      h.tick();
      await flight();
    },
    /** Core restarts: memory gone, the store stays. */
    restartCore: () => {
      h = make();
      return h;
    },
    flight,
  };
}

/** The host silent since `ago` before now. */
const silentFor = (w: { now: number; said: HostSaid }, ago: number) => (w.said = { state: 'silent', since: w.now - ago });

test('a host silent for less than five minutes is not restarted; at five minutes it is restarted once, each step saved before it is taken', async () => {
  const x = world();
  silentFor(x.w, 4 * min);
  await x.tick();
  assert.equal(x.runs().length, 0);
  x.w.now += min;
  // The record says "quitting" before the quit is asked, "starting" before the app is opened.
  const seen: string[] = [];
  x.w.onRun = (cmd, args) => void seen.push(`${cmd.split('/').pop()} ${args[0]}: ${x.runs().at(-1)?.phase}`);
  await x.tick();
  assert.deepEqual(seen, ['orbctl stop: quitting', 'osascript -e: quitting', 'open -a: starting', 'orbctl start: starting']);
  const [r] = x.runs();
  assert.equal(r.outcome, 'back');
  assert.equal(r.phase, 'done');
  assert.equal(r.forced, undefined);
  assert.equal(x.w.applied, 1, "the engines' own start brings the containers up, once");
  assert.ok(r.dockerAfterS !== undefined && r.enginesAfterS !== undefined);
  assert.deepEqual(x.w.calls.filter((c) => c.startsWith('kill')), [], 'nothing ended by force');
  // Each step in the log, the decision with what the Mac looked like, and the owner told.
  const log = x.w.logs.join('\n');
  assert.match(log, /has not answered for 5 min \(\d+ looks without an answer\): restarting it \(restart 1 of at most 3 in 6 hours.*load average 9\.0.*swap used.*memory free: 12%.*about a hang.*playing: nobody watching/);
  for (const step of [/quit asked \(orbctl stop\): ended in/, /quit asked \(quit app\): ended in/, /quit done in \d+ s/, /start asked \(open the app\)/, /docker answers after \d+ s/, /the engines' start asked/, /the engines are up after \d+ s/, /was restarted and answers again/])
    assert.match(log, step);
  assert.deepEqual(x.w.sent, ['✅ The program that runs the downloads on the Mac stopped answering, so CineHarbor restarted it. Downloads are back.']);
  // The host's own words about the hang are kept for the report.
  assert.deepEqual(r.hangLines, ['vmgr: sampling stacks due to VM hang']);
});

test('a host that answers, slowly or not, or of which nothing is said, is never restarted', async () => {
  const x = world();
  for (const said of [{ state: 'answers' }, { state: 'unsaid' }] as HostSaid[]) {
    x.w.said = said;
    for (let i = 0; i < 20; i++) {
      x.w.now += min;
      await x.tick();
    }
  }
  assert.deepEqual(x.runs(), []);
  assert.deepEqual(x.w.calls, []);
});

test('nothing is restarted while the engines are held, Stop everything, a library switch, a disk disconnect or erase, an update or a start is on its way; the log says why once', async () => {
  const cases: [string, (w: ReturnType<typeof world>['w']) => void, RegExp][] = [
    ['held', (w) => (w.holds = ['stop_everything']), /held on purpose/],
    ['stop everything', (w) => w.store.set('quiet.all', { phase: 'stopping' }), /"Stop everything" is on/],
    ['switch', (w) => w.store.set('migrate', { phase: 'copied', engineHold: true }), /library switch/],
    ['disconnect', (w) => w.store.set('disks.disconnected', { slug: 'x', name: 'Disk', at: 1 }), /being disconnected/],
    ['erase', (w) => w.store.set('disks.erase', { phase: 'erasing', startedAt: w.now }), /being erased/],
    ['update', (w) => (w.updating = true), /update of CineHarbor/],
    ['start', (w) => ((w.applying = true), (w.phase = 'pulling')), /start of the engines is on its way/],
  ];
  for (const [name, set, words] of cases) {
    const x = world();
    set(x.w);
    silentFor(x.w, 6 * min);
    for (let i = 0; i < 4; i++) {
      await x.tick();
      x.w.now += 30_000;
    }
    assert.deepEqual(x.runs(), [], name);
    assert.deepEqual(x.w.calls, [], name);
    assert.equal(x.w.logs.filter((l) => words.test(l)).length, 1, `${name}: ${x.w.logs.join(' | ')}`);
  }
});

test('a start of the engines that is itself waiting for docker does not hold the restart up', async () => {
  const x = world();
  x.w.applying = true;
  x.w.phase = 'starting_docker';
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.equal(x.runs()[0]?.outcome, 'back');
});

test('never twice within 30 minutes, never more than 3 in 6 hours; then it only says so, and tells the owner once', async () => {
  const x = world();
  x.w.dockerAt = null; // every restart fails: the host stays silent
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.equal(x.runs().length, 1);
  assert.equal(x.runs()[0].outcome, 'failed');
  // Inside the 30 minutes: nothing.
  x.w.now = x.runs()[0].at + COOLDOWN_MS - min;
  await x.tick();
  assert.equal(x.runs().length, 1);
  assert.equal(x.w.logs.filter((l) => /less than 30 minutes ago/.test(l)).length, 1);
  for (let i = 2; i <= CAP; i++) {
    x.w.now = x.runs().at(-1)!.at + COOLDOWN_MS;
    await x.tick();
    assert.equal(x.runs().length, i);
  }
  // Up to the sixth hour after the first.
  for (let i = 0; i < 5; i++) {
    x.w.now += COOLDOWN_MS;
    await x.tick();
  }
  assert.equal(x.runs().length, CAP, 'the fourth within 6 hours is not made');
  assert.equal(x.w.logs.filter((l) => /restarted 3 times in the last 6 hours: the owner decides now/.test(l)).length, 1);
  assert.equal(x.w.sent.filter((s) => /will not try again by itself/.test(s)).length, 1);
  assert.equal(x.w.sent.filter((s) => /did not come back.*quit OrbStack and open it again/.test(s)).length, CAP);
  // Six hours after the first, a restart may be made again.
  x.w.now = x.runs()[0].at + 6 * 60 * min + min;
  x.w.dockerAt = 0;
  await x.tick();
  assert.equal(x.runs().length, CAP + 1);
});

test('a host that does not quit when asked has its own processes ended, TERM then KILL, and only those inside the app', async () => {
  const ps = ['  101 /Applications/OrbStack.app/Contents/MacOS/OrbStack', '  102 /Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper vmgr', '  103 /Applications/OrbStack.app2/Contents/MacOS/x', '  104 /usr/bin/orbstack-like /Applications/OrbStack.app/x', '  105 grep OrbStack', `  ${process.pid} /Applications/OrbStack.app/Contents/MacOS/self`].join('\n');
  assert.deepEqual(pidsInside(ps, [APP]), [101, 102]);
  // The app's folder as the Mac spells it in another case, and the copy under the home folder, are the app too.
  const home = '/Users/someone/Applications/OrbStack.app';
  const other = ['  201 /applications/orbstack.app/Contents/MacOS/OrbStack', `  202 ${home}/Contents/MacOS/OrbStack`, '  203 /Applications/OrbStackHelper/x'].join('\n');
  assert.deepEqual(pidsInside(other, [APP, home]), [201, 202]);

  const x = world();
  x.w.pids = [101, 102];
  x.w.quitEnds = false;
  x.w.termEnds = false;
  silentFor(x.w, 5 * min);
  await x.tick();
  const r = x.runs()[0];
  assert.equal(r.outcome, 'back');
  assert.equal(r.forced, true);
  assert.deepEqual(x.w.calls.filter((c) => c.startsWith('kill')), ['kill SIGTERM 101,102', 'kill SIGKILL 101,102']);
  assert.ok(x.w.calls.indexOf('kill SIGKILL 101,102') < x.w.calls.indexOf(`open -a ${APP}`));
  assert.match(x.w.logs.join('\n'), /still running after 60 s: ending its 2 process\(es\) \(TERM\)[\s\S]*still there after 10 s: KILL[\s\S]*ended by force/);
});

test('processes that outlive KILL: the app is still asked to open (nothing is left down in silence), the restart failed and the owner is told what to do', async () => {
  const x = world();
  x.w.pids = [101];
  x.w.quitEnds = x.w.termEnds = x.w.killEnds = false;
  silentFor(x.w, 5 * min);
  await x.tick();
  const r = x.runs()[0];
  assert.equal(r.outcome, 'failed');
  assert.equal(r.why, 'could_not_quit');
  assert.ok(x.w.calls.includes(`open -a ${APP}`), x.w.calls.join('; '));
  assert.equal(x.w.applied, 0);
  assert.match(x.w.sent.join('\n'), /quit OrbStack and open it again/);
});

test("after the forced stop, the Mac's own virtual machine processes still there are counted in the log and never ended", async () => {
  const x = world();
  x.w.pids = [101];
  x.w.quitEnds = false;
  x.w.vm = 2;
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.match(x.w.logs.join('\n'), /2 process\(es\) of the Mac's own virtual machine service still running \(OrbStack's machine, possibly other virtual machines too; not ended by Core\)/);
  assert.deepEqual(x.w.calls.filter((c) => c.startsWith('kill')), ['kill SIGTERM 101']);
});

test('a list of processes that cannot be read ends nothing by force: whether it quit is not known, and the host is started', async () => {
  const x = world();
  x.w.pids = null;
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.deepEqual(x.w.calls.filter((c) => c.startsWith('kill')), []);
  assert.equal(x.runs()[0].outcome, 'back');
  assert.match(x.w.logs.join('\n'), /whether it quit is not known/);
});

test('docker that does not answer within 10 minutes of the start: failed, said with its step, and the engines are not started from here; a start OrbStack took is not asked again', async () => {
  const x = world();
  x.w.dockerAt = null;
  silentFor(x.w, 5 * min);
  await x.tick();
  const r = x.runs()[0];
  assert.equal(r.outcome, 'failed');
  assert.equal(r.why, 'docker_not_back');
  assert.equal(x.w.applied, 0);
  assert.ok(r.steps.some((s) => /docker did not answer within 10 minutes/.test(s)));
  // A wait with a limit: the clock moved by about ten minutes, not for ever.
  assert.ok(r.endedAt! - r.at < 14 * min);
  assert.equal(x.w.calls.filter((c) => c.startsWith('orbctl start')).length, 1);
});

test('OrbStack refuses the start while its machine from before is still shutting down: Core says so, asks again every 90 s, never ends that process, and the host is back when docker answers 7 minutes later', async () => {
  const x = world();
  x.w.dockerAt = null;
  // As on Nov 26: the old machine took about 8 minutes to end; until then every start is refused.
  x.w.startRefusal = "level=error msg=\"previous vmgr is stuck exiting and can't release its lock\" pid=4242";
  silentFor(x.w, 5 * min);
  let opened = 0;
  x.w.onRun = (cmd, args) => {
    if (cmd === 'open') opened = x.w.now;
    if (args[0] === 'start' && opened && x.w.now - opened >= 5 * min) x.w.startRefusal = null;
  };
  x.w.onDocker = () => {
    if (opened && x.w.now - opened >= 7 * min) x.w.dockerAt = 0;
  };
  await x.tick();
  const r = x.runs()[0];
  assert.equal(r.outcome, 'back', r.steps.join('\n'));
  assert.equal(x.w.applied, 1);
  assert.ok(r.steps.some((s) => /start asked \(orbctl start\): failed after 90 s; OrbStack's machine from before is still shutting down \(waited for, never ended by CineHarbor\)/.test(s)), r.steps.join('\n'));
  assert.ok(r.steps.some((s) => /start asked again \(orbctl start\): ended in 1 s/.test(s)), r.steps.join('\n'));
  assert.ok(x.w.calls.filter((c) => c.startsWith('orbctl start')).length >= 3);
  assert.deepEqual(x.w.calls.filter((c) => c.startsWith('kill')), [], 'nothing ended by force');
  // Counted from the first start asked, which OrbStack refused after its own 90 s.
  assert.ok(r.dockerAfterS! >= 5 * 60, String(r.dockerAfterS));
});

test('engines held while the host comes back are not started; engines whose start does not end in 10 minutes are said as late', async () => {
  const held = world();
  held.w.onRun = (cmd) => void (cmd === 'open' && (held.w.holds = ['stop_everything']));
  silentFor(held.w, 5 * min);
  await held.tick();
  assert.equal(held.runs()[0].outcome, 'back');
  assert.equal(held.w.applied, 0);

  const late = world();
  late.w.applyEnds = false;
  late.w.phase = 'error';
  silentFor(late.w, 5 * min);
  await late.tick();
  assert.equal(late.runs()[0].outcome, 'engines_late');
  assert.equal(late.w.applied, 1);
});

test('the second look after the snapshot: a host that answered meanwhile, or a hold that came, is not restarted', async () => {
  const x = world();
  x.w.snapshotHook = () => void (x.w.said = { state: 'answers' });
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.deepEqual(x.runs(), []);
  assert.deepEqual(x.w.calls, []);

  const y = world();
  y.w.snapshotHook = () => void (y.w.holds = ['library_switch']);
  silentFor(y.w, 5 * min);
  await y.tick();
  assert.deepEqual(y.runs(), []);
  assert.match(y.w.logs.join('\n'), /not made — the engines are held on purpose/);
});

test('one restart at a time: ticks while one is on its way start nothing more', async () => {
  const x = world();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  silentFor(x.w, 5 * min);
  const h = x.h();
  const mac = (h as unknown as { mac: HostMac }).mac;
  const docker = mac.dockerAnswers;
  mac.dockerAnswers = async () => (await gate, docker());
  h.tick();
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
    h.tick();
  }
  release();
  await x.flight();
  assert.equal(x.runs().length, 1);
  assert.equal(x.w.calls.filter((c) => c.startsWith('osascript')).length, 1);
});

test('a restart of Core in the middle carries on from the start of the host; one older than everything can take is ended as cut', async () => {
  const at = START - 3 * min;
  const x = world({ stored: [{ at, silentSince: at - 5 * min, phase: 'quitting', steps: ['+0 s quit asked (orbctl stop): ended in 1 s'] }] });
  const h = x.restartCore();
  h.resume();
  await x.flight();
  const r = x.runs()[0];
  assert.equal(r.outcome, 'back');
  assert.equal(r.resumed, START);
  assert.ok(!x.w.calls.some((c) => /stop|osascript|kill/.test(c)), x.w.calls.join('; '));
  assert.ok(x.w.calls.includes(`open -a ${APP}`));
  // A tick meanwhile never begins a second one beside it.
  assert.equal(x.runs().length, 1);

  const old = START - ACTIVE_LIMIT_MS - min;
  const y = world({ stored: [{ at: old, silentSince: old - 5 * min, phase: 'waiting', steps: [] }] });
  y.restartCore().resume();
  await y.flight();
  assert.equal(y.runs()[0].outcome, 'cut');
  assert.deepEqual(y.w.calls, []);
});

test('Home says it: on its way, back, failed while the host still does not answer, the cap reached', () => {
  const now = START;
  const silent: HostSaid = { state: 'silent', since: now - 40 * min };
  const run = (o: Partial<Restart>): Restart => ({ at: now - 20 * min, silentSince: now - 30 * min, phase: 'done', steps: [], endedAt: now - 18 * min, ...o });
  assert.equal(restartItem([run({ phase: 'waiting', endedAt: undefined })], silent, now)?.params.state, 'running');
  assert.deepEqual(restartItem([run({ outcome: 'back' })], { state: 'answers' }, now), { id: 'hostRestart', level: 'info', params: { state: 'back', at: new Date(now - 20 * min).toISOString() } });
  assert.equal(restartItem([run({ outcome: 'back', endedAt: now - 4 * 60 * min })], { state: 'answers' }, now), null, 'not said for ever');
  assert.equal(restartItem([run({ outcome: 'failed' })], silent, now)?.level, 'error');
  assert.equal(restartItem([run({ outcome: 'failed' })], { state: 'answers' }, now), null, 'a host that answers again needs nobody');
  const three = [run({ at: now - 120 * min, outcome: 'failed' }), run({ at: now - 80 * min, outcome: 'failed' }), run({ at: now - 40 * min, outcome: 'failed' })];
  // The two lines that ask the owner to quit the host and open it again carry its name (the screen's words name none).
  assert.deepEqual(restartItem(three, silent, now), { id: 'hostRestart', level: 'warn', params: { state: 'cap', at: new Date(now - 40 * min).toISOString(), name: HOSTS[chosenHostId()].name } });
});

test('State now says the last restart, and marks one left on its way past its limit', () => {
  const base = { now: START, holds: [], engines: { phase: 'ready' } };
  const line = (runs: Restart[]) => stateNow({ ...base, get: <T>(k: string) => (k === KEY ? (runs as T) : null) }).find((l) => l.machine === "Engines' host restarts");
  assert.equal(line([])?.state, 'none by Core');
  const done: Restart = { at: START - 60 * min, silentSince: START - 66 * min, phase: 'done', steps: [], outcome: 'back', endedAt: START - 58 * min, dockerAfterS: 40 };
  assert.match(line([done])!.state, /last at 09:00 UTC: back after 120 s; 1 in the last 6 hours \(at most 3\)/);
  assert.deepEqual(line([done])!.broken, []);
  const stuck: Restart = { at: START - ACTIVE_LIMIT_MS - min, silentSince: START - 40 * min, phase: 'waiting', steps: [] };
  assert.match(line([stuck])!.state, /restarting the host since/);
  assert.deepEqual(line([stuck])!.broken, ["a restart of the engines' host has been on its way for over 35 minutes"]);
  assert.deepEqual(line([{ ...stuck, at: START - 2 * min }])!.broken, []);
});

test("the report lists each restart with its times, its steps and its outcome", () => {
  const r: Restart = { at: START, silentSince: START - 5 * min, phase: 'done', steps: ['+1 s quit asked (orbctl stop): no answer in 60 s'], outcome: 'failed', why: 'docker_not_back', endedAt: START + 300_000, snapshot: ['load average 1.0 1.0 1.0 (8 processors)'], hangLines: ['vmgr: VM hang'] };
  const text = restartLines([r], START + 10 * min, false).join('\n');
  assert.match(text, /2026-11-18 10:00 UTC — silent since 09:55 UTC — failed \(docker_not_back\), 300 s in all/);
  assert.match(text, /at the decision: load average/);
  assert.match(text, /\+1 s quit asked \(orbctl stop\): no answer in 60 s/);
  assert.match(text, /the host's own log: vmgr: VM hang/);
  assert.match(restartLines([], START, false)[0], /none$/);
});

test('a library disk that is not at its place keeps the host from being restarted: opened again, every container would start by itself', async () => {
  const x = world();
  x.w.disksAway = true;
  silentFor(x.w, 6 * min);
  await x.tick();
  assert.deepEqual(x.runs(), []);
  assert.deepEqual(x.w.calls, []);
  assert.match(x.w.logs.join('\n'), /not restarting it now — a library disk is not at its place/);
});

test('a reason that appears while the host quits leaves it closed: said in the log, on Home and to the owner, and the engines are not started from here', async () => {
  for (const [name, set] of [
    ['disk', (w: ReturnType<typeof world>['w']) => (w.disksAway = true)],
    ['hold', (w: ReturnType<typeof world>['w']) => (w.holds = ['stop_everything'])],
  ] as const) {
    const x = world();
    x.w.onRun = (cmd) => void (cmd === 'osascript' && set(x.w));
    silentFor(x.w, 5 * min);
    await x.tick();
    const r = x.runs()[0];
    assert.equal(r.outcome, 'left_quit', name);
    assert.ok(!x.w.calls.some((c) => c.startsWith('open') || c.endsWith('start')), `${name}: ${x.w.calls.join('; ')}`);
    assert.equal(x.w.applied, 0);
    assert.match(x.w.logs.join('\n'), /left closed/, name);
    assert.match(x.w.sent.join('\n'), /left it closed/, name);
    assert.equal(restartItem(x.runs(), { state: 'unsaid' }, x.w.now)?.params.state, 'left_quit', name);
  }
});

test('time the Mac slept is not counted in a wait: docker that answers after the sleep is back, not "did not answer within 10 minutes"', async () => {
  const x = world();
  x.w.dockerAt = null;
  let looks = 0;
  // The Mac sleeps for an hour at the first look; docker answers at the third.
  x.w.onDocker = () => {
    looks++;
    if (looks === 1) x.w.now += 60 * min;
    if (looks === 3) x.w.dockerAt = 0;
  };
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.equal(x.runs()[0].outcome, 'back');
});

test("Home's words: engines still starting are not \"came back\", a failure is said only while the host does not answer, and the host-silent line says whether a restart can come", () => {
  const now = START;
  const run = (o: Partial<Restart>): Restart => ({ at: now - 20 * min, silentSince: now - 30 * min, phase: 'done', steps: [], endedAt: now - 18 * min, ...o });
  assert.equal(restartItem([run({ outcome: 'engines_late' })], { state: 'answers' }, now)?.params.state, 'late');
  assert.equal(restartItem([run({ outcome: 'failed' })], { state: 'unsaid' }, now), null);
  const x = world();
  silentFor(x.w, 2 * min);
  assert.equal(x.h().prospect(), 'soon');
  x.w.disksAway = true;
  assert.equal(x.h().prospect(), 'disk_away');
  x.w.disksAway = false;
  x.w.store.set(KEY, [run({ at: now - 10 * min, outcome: 'failed' })]);
  assert.equal(x.h().prospect(), 'cooldown');
});

test("the host's own lines kept with a restart have their addresses masked", () => {
  const line = maskHang(`vmgr: VM hang, forward to ${[10, 0, 0, 7].join('.')}:2375 failed`);
  assert.doesNotMatch(line, /10\.0\.0\.7/);
  assert.match(line, /VM hang/);
});

test('a host left closed is opened by the engines\' own start once the reason is over, asked once', async () => {
  const x = world();
  x.w.onRun = (cmd) => void (cmd === 'osascript' && (x.w.disksAway = true));
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.equal(x.runs()[0].outcome, 'left_quit');
  x.w.onRun = () => {};
  x.w.now += min;
  await x.tick();
  assert.equal(x.w.applied, 0, 'not while the disk is away');
  x.w.disksAway = false;
  for (let i = 0; i < 3; i++) {
    x.w.now += 30_000;
    await x.tick();
  }
  assert.equal(x.w.applied, 1);
  assert.match(x.w.logs.join('\n'), /the reason it was left closed is over \(disk_away\)/);
});

test('Stop everything pressed while the host quits, still waiting for seeding: the host is opened (that wait reads the download program); once it stops the engines, it is not', async () => {
  const x = world();
  x.w.onRun = (cmd) => void (cmd === 'osascript' && x.w.store.set('quiet.all', { phase: 'waiting', at: x.w.now }));
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.ok(x.w.calls.includes(`open -a ${APP}`), x.w.calls.join('; '));
  assert.equal(x.runs()[0].outcome, 'back');

  const y = world();
  y.w.onRun = (cmd) => void (cmd === 'osascript' && y.w.store.set('quiet.all', { phase: 'stopping', at: y.w.now }));
  silentFor(y.w, 5 * min);
  await y.tick();
  assert.equal(y.runs()[0].outcome, 'left_quit');
  assert.equal(y.runs()[0].why, 'stop_everything');
});

test("a reason that appears while the host quits, with the engines that use the library disks known stopped by Core's own stop: opened all the same (remote access comes back), the engines not started", async () => {
  const x = world();
  x.w.onRun = (cmd) => void (cmd === 'osascript' && ((x.w.disksAway = true), (x.w.knownStopped = true)));
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.ok(x.w.calls.includes(`open -a ${APP}`), x.w.calls.join('; '));
  assert.equal(x.w.applied, 0);
  assert.equal(x.runs()[0].outcome, 'back');
  assert.match(x.w.logs.join('\n'), /opened all the same: the engines that use the library disks are known stopped/);
  assert.match(x.w.logs.join('\n'), /the engines are not started: a library disk is not at its place/);
});

test("while Core decides (the snapshot), the engines' start already waits; and no restart begins while the engines' start is opening the host itself", async () => {
  const x = world();
  let seen: boolean | null = null;
  x.w.snapshotHook = () => void (seen = x.h().quittingOrOpening());
  silentFor(x.w, 5 * min);
  await x.tick();
  assert.equal(seen, true);

  const y = world();
  y.w.opening = true;
  y.w.applying = true;
  y.w.phase = 'starting_docker';
  silentFor(y.w, 5 * min);
  await y.tick();
  assert.deepEqual(y.runs(), []);
  assert.match(y.w.logs.join('\n'), /a start of the engines is on its way/);
});
