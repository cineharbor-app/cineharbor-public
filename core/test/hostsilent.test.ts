import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostSilence } from '../src/system/hostsilent.ts';

// "The engines' host does not answer": two minutes in which the home-network watch's look at the host got no answer
// AND docker itself did not answer, while the engines are meant to run. It is only said; nothing is started or stopped.

const START = Date.UTC(2026, 10, 16, 2, 0, 0);
const min = 60_000;

/** A made-up watch, a made-up docker view, a made-up store and a clock, moved by hand. */
function world(stored?: unknown) {
  const w = {
    now: START,
    /** What the watch's look at the host gets: true an answer, false none, 'refused' nothing listening. */
    host: true as boolean | 'refused',
    /** What docker gives when asked: true an answer, false none. */
    docker: true,
    /** Whether somebody else keeps the shared docker view fresh (the status readers). */
    othersAsk: true,
    meant: true,
    asked: 0,
    store: new Map<string, unknown>(stored ? [['host.silent', stored]] : []),
  };
  let hostSince: number | null = null;
  let hostLast: number | null = null;
  let dock: { at: number; quietSince: number | null } | null = null;
  const askDocker = () => (dock = { at: w.now, quietSince: w.docker ? null : (dock?.quietSince ?? w.now) });
  const parts = {
    watch: { hostRun: () => ({ silentSince: hostSince, lastAt: hostLast }) },
    stack: {
      meantToRun: () => w.meant,
      dockerAnswers: () => dock,
      lookAtDocker: () => {
        w.asked++;
        askDocker();
      },
    },
    state: { get: <T>(k: string) => (w.store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void w.store.set(k, structuredClone(v)) },
    now: () => w.now,
  };
  const make = () => new HostSilence(parts);
  let h = make();
  /** `n` looks of the watch, 30 seconds apart, each followed by the step the watch runs after its round. */
  const looks = (n: number) => {
    for (let i = 0; i < n; i++) {
      w.now += 30_000;
      hostLast = w.now;
      hostSince = w.host === false ? (hostSince ?? w.now) : null;
      if (w.othersAsk) askDocker();
      h.step();
    }
  };
  return {
    w,
    looks,
    said: () => h.said(),
    lines: () => h.lines(),
    stretches: () => w.store.get('host.silent') as { since: string; until?: string }[] | undefined,
    /** Core restarts: what was in memory is gone (the fact, the watch's looks, the docker view); the store stays. */
    restart: (awayMs = 0) => {
      hostSince = hostLast = dock = null;
      w.now += awayMs;
      h = make();
    },
    /** The Mac sleeps: time passes with no look at all, and the watch's row of looks starts again at the next one. */
    sleep: (ms: number) => {
      w.now += ms;
      hostSince = null;
    },
  };
}
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

test("two minutes in which neither the host's page nor docker answered are said, with when it began, and not a look sooner", () => {
  const x = world();
  x.looks(2);
  assert.deepEqual(x.said(), { state: 'answers' });
  x.w.host = false;
  x.w.docker = false;
  x.looks(4); // silent since 02:01:30; now 02:03:00
  assert.deepEqual(x.said(), { state: 'answers' }, 'a minute and a half is not said yet');
  assert.equal(x.stretches(), undefined, 'and nothing is stored');
  x.looks(1); // 02:03:30: two minutes
  const said = x.said();
  assert.equal(said.state, 'silent');
  assert.equal(said.state === 'silent' && clock(said.since), '02:01');
  assert.deepEqual(x.stretches(), [{ since: new Date(START + 1.5 * min).toISOString(), seen: new Date(START + 3.5 * min).toISOString() }]);
});

test("only one of the two silent is not said: the page silent while docker answers, docker silent while the page answers, nothing listening", () => {
  const page = world();
  page.w.host = false;
  page.looks(10);
  assert.deepEqual(page.said(), { state: 'answers' });

  const docker = world();
  docker.w.docker = false;
  docker.looks(10);
  assert.deepEqual(docker.said(), { state: 'answers' });

  // "Nothing listens there" is an answer of the place: the engines stopped or starting, not a host that hangs.
  const refused = world();
  refused.w.host = 'refused';
  refused.w.docker = false;
  refused.looks(10);
  assert.deepEqual(refused.said(), { state: 'answers' });
  for (const x of [page, docker, refused]) assert.equal(x.stretches(), undefined);
});

test('engines held or stopped on purpose: nothing is said, nothing is stored, and docker is not asked for it', () => {
  const x = world();
  x.w.meant = false;
  x.w.host = false;
  x.w.docker = false;
  x.w.othersAsk = false;
  x.looks(20);
  assert.deepEqual(x.said(), { state: 'unsaid' });
  assert.equal(x.stretches(), undefined);
  assert.equal(x.w.asked, 0);
});

test('the first answer of either ends it, and the stretch is kept with its end', () => {
  for (const which of ['host', 'docker'] as const) {
    const x = world();
    x.w.host = false;
    x.w.docker = false;
    x.looks(8); // silent 02:00:30 – 02:04:00
    assert.equal(x.said().state, 'silent');
    if (which === 'host') x.w.host = true;
    else x.w.docker = true;
    x.looks(1);
    assert.deepEqual(x.said(), { state: 'answers' }, which);
    assert.deepEqual(x.stretches(), [{ since: new Date(START + 0.5 * min).toISOString(), until: new Date(START + 4.5 * min).toISOString() }]);
    assert.match(x.lines().join('\n'), /2026-11-16 02:00–02:04 UTC \(4 min\)/);
  }
});

test('engines held in the middle of it: it is no longer said, and the stretch ends there', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6);
  assert.equal(x.said().state, 'silent');
  x.w.meant = false;
  assert.deepEqual(x.said(), { state: 'unsaid' }, 'at once, not at the next look');
  x.looks(1);
  assert.equal(x.stretches()?.[0].until, new Date(START + 3.5 * min).toISOString());
});

test('only the last 10 stretches are kept', () => {
  const x = world();
  for (let i = 0; i < 12; i++) {
    x.w.host = false;
    x.w.docker = false;
    x.looks(5);
    x.w.host = true;
    x.w.docker = true;
    x.looks(1);
  }
  const kept = x.stretches()!;
  assert.equal(kept.length, 10);
  assert.ok(kept.every((s) => s.until));
  assert.equal(kept[0].since, new Date(START + 6.5 * min).toISOString(), 'the two oldest are gone');
  assert.equal(x.lines().filter((l) => /UTC \(/.test(l)).length, 10);
});

test("a restart of Core in the middle, the host still silent: it is said again only after this run's own two minutes, then from when it first began, as one stretch", () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(8); // said since 02:00:30, last look 02:04:00
  const since = new Date(START + 0.5 * min).toISOString();
  x.restart(min);
  assert.deepEqual(x.said(), { state: 'unsaid' }, 'nothing seen yet: neither "does not answer" nor "answers again"');
  assert.match(x.lines().join('\n'), /2026-11-16 02:00 UTC – last seen at 02:04, its end was not seen yet/);
  x.looks(4); // this run saw 1.5 minutes of it
  assert.deepEqual(x.said(), { state: 'unsaid' }, 'one look, or a minute and a half, is not enough to say it again');
  x.looks(1);
  assert.deepEqual(x.said(), { state: 'silent', since: Date.parse(since) });
  assert.equal(x.stretches()?.length, 1);
  assert.equal(x.stretches()?.[0].since, since);
  assert.match(x.lines().join('\n'), /2026-11-16 02:00 UTC – not over/);
});

test('Core comes back long after a stored silent stretch (the Mac was restarted): the first silent looks do not say "not answering since yesterday"', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6); // said since 02:00:30, last look 02:03:00
  x.restart(24 * 60 * min);
  x.looks(2); // the host's page and docker are not up yet
  assert.deepEqual(x.said(), { state: 'unsaid' }, 'neither the old silence nor "answers again"');
  x.looks(3); // two minutes of it in this run
  const said = x.said();
  assert.equal(said.state, 'silent');
  assert.equal(said.state === 'silent' && new Date(said.since).toISOString(), '2026-11-17T02:03:30.000Z', "a new stretch, from this run's first silent look");
  assert.deepEqual(x.stretches()?.[0], { since: new Date(START + 0.5 * min).toISOString(), until: new Date(START + 3 * min).toISOString(), endSeen: false }, 'the old one ends at its last look');
  const text = x.lines().join('\n');
  assert.match(text, /2026-11-16 02:00–02:03 UTC \(3 min seen; its end was not seen\)/);
  assert.match(text, /2026-11-17 02:03 UTC – not over \(2 min so far\)/);
  assert.doesNotMatch(text, /14\d\d min/);
});

test('time switched off is not printed as silence: a stretch that Core finds answered a day later ends at its last look, its end not seen', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6);
  x.restart(24 * 60 * min);
  x.w.host = true;
  x.w.docker = true;
  x.looks(1);
  assert.deepEqual(x.said(), { state: 'answers' });
  assert.deepEqual(x.stretches(), [{ since: new Date(START + 0.5 * min).toISOString(), until: new Date(START + 3 * min).toISOString(), endSeen: false }]);
  assert.match(x.lines().join('\n'), /2026-11-16 02:00–02:03 UTC \(3 min seen; its end was not seen\)$/);
});

test('time asleep is not printed as silence: a stretch whose looks stopped for hours ends at the last look before the sleep', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6); // said since 02:00:30, last look 02:03:00
  x.sleep(6 * 60 * min);
  assert.deepEqual(x.said(), { state: 'unsaid' }, 'with no look for hours nothing is known of now');
  assert.match(x.lines().join('\n'), /2026-11-16 02:00 UTC – last seen at 02:03, its end was not seen yet/);
  x.w.host = true;
  x.w.docker = true;
  x.looks(1);
  assert.deepEqual(x.said(), { state: 'answers' });
  assert.deepEqual(x.stretches(), [{ since: new Date(START + 0.5 * min).toISOString(), until: new Date(START + 3 * min).toISOString(), endSeen: false }]);
  assert.match(x.lines().join('\n'), /2026-11-16 02:00–02:03 UTC \(3 min seen; its end was not seen\)$/);

  // Still silent after the sleep: a new stretch after its own two minutes, not six hours of silence.
  const y = world();
  y.w.host = false;
  y.w.docker = false;
  y.looks(6);
  y.sleep(6 * 60 * min);
  y.looks(4);
  assert.deepEqual(y.said(), { state: 'unsaid' });
  y.looks(1);
  const said = y.said();
  assert.equal(said.state === 'silent' && new Date(said.since).toISOString(), '2026-11-16T08:03:30.000Z');
  assert.equal(y.stretches()?.length, 2);
  assert.equal(y.stretches()?.[0].until, new Date(START + 3 * min).toISOString());
});

test('a few rounds missed in the middle (a short stall of the watch) do not cut a stretch in two', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6);
  x.w.now += 3 * min;
  x.looks(1);
  assert.deepEqual(x.said(), { state: 'silent', since: START + 0.5 * min });
  assert.equal(x.stretches()?.length, 1);
});

test('engines not meant to run for one look in the middle: the silence is counted again from when they were meant to run, and no two stretches begin at the same time', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(6); // said since 02:00:30
  x.w.meant = false;
  x.looks(1); // 02:03:30: the stretch ends
  x.w.meant = true;
  x.looks(1); // 02:04:00: meant to run again, both silent all along
  assert.deepEqual(x.said(), { state: 'answers' }, 'a host that was allowed to be down a moment ago gets its two minutes');
  x.looks(3);
  assert.deepEqual(x.said(), { state: 'answers' });
  x.looks(1); // 02:06:00
  assert.deepEqual(x.said(), { state: 'silent', since: START + 4 * min });
  const kept = x.stretches()!;
  assert.equal(kept.length, 2);
  assert.equal(kept[0].until, new Date(START + 3.5 * min).toISOString());
  assert.equal(new Set(kept.map((s) => s.since)).size, 2);
  const starts = x.lines().slice(1).map((l) => l.trim().slice(0, 16));
  assert.equal(new Set(starts).size, starts.length, 'the report never lists the same start twice');
});

test('a restart of Core in the middle, and the host answers afterwards: the stretch is closed at the first look, and a new silence is a new stretch', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(8);
  x.restart();
  x.w.host = true;
  x.w.docker = true;
  x.w.now += min;
  x.looks(1); // 02:05:30
  assert.deepEqual(x.said(), { state: 'answers' });
  assert.equal(x.stretches()?.[0].until, new Date(START + 5.5 * min).toISOString());
  x.w.host = false;
  x.w.docker = false;
  x.looks(3);
  assert.deepEqual(x.said(), { state: 'answers' }, 'a new silence needs its own two minutes');
  x.looks(2);
  assert.equal(x.said().state, 'silent');
  assert.equal(x.stretches()?.length, 2);
});

test('a Mac that slept: looks from before the sleep say nothing about now', () => {
  const x = world();
  x.w.host = false;
  x.w.docker = false;
  x.looks(3);
  x.w.now += 60 * min; // no look in between
  assert.deepEqual(x.said(), { state: 'answers' }, 'a minute and a half before the sleep is not two minutes');
  const y = world();
  y.w.host = false;
  y.w.docker = false;
  y.looks(6);
  y.w.now += 60 * min;
  assert.equal(y.said().state, 'unsaid', 'neither "does not answer" nor "answers again" until a look says which');
});

test("docker is asked for this at most once a minute, and only while the host's page is silent and nobody else has asked", () => {
  const x = world();
  x.w.othersAsk = false;
  x.looks(10);
  assert.equal(x.w.asked, 0, 'all is well: no question');
  x.w.host = false;
  x.w.docker = false;
  x.looks(10); // five minutes
  assert.equal(x.w.asked, 5);
  assert.equal(x.said().state, 'silent', 'and its own questions are enough to know');
  const y = world();
  y.w.host = false;
  y.w.docker = false;
  y.looks(10);
  assert.equal(y.w.asked, 0, 'the shared view is fresh: no question');
});

test('the report: no stretch yet says so, and no line holds an address or a name', () => {
  const x = world();
  assert.deepEqual(x.lines(), ["The host's silent stretches (the last 10): none seen"]);
  x.w.host = false;
  x.w.docker = false;
  x.looks(8);
  const text = x.lines().join('\n');
  assert.match(text, /^The host's silent stretches \(the last 10\):\n {2}2026-11-16 02:00 UTC – not over \(4 min so far\)$/);
  assert.doesNotMatch(text, /\d+\.\d+\.\d+\.\d+|\/Users\//);
});

// Nov 22: the host went silent ten times while a long disk copy ran, and only the one stretch that ended in a restart
// kept what the Mac looked like. The others said nothing about the copy, OrbStack's own program or the memory.
test('each silent stretch keeps what the Mac looked like at its start, taken once, and the report says it under that stretch', async () => {
  const store = new Map<string, unknown>();
  let now = START;
  let hostSince: number | null = null;
  let hostLast: number | null = null;
  let dock: { at: number; quietSince: number | null } | null = null;
  let taken = 0;
  const h = new HostSilence({
    watch: { hostRun: () => ({ silentSince: hostSince, lastAt: hostLast }) },
    stack: { meantToRun: () => true, dockerAnswers: () => dock, lookAtDocker: () => {} },
    state: { get: <T>(k: string) => (store.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void store.set(k, structuredClone(v)) },
    now: () => now,
    snapshot: async () => (taken++, ['memory free: 87%', "OrbStack Helper: 202% of one processor, 3410 MB", "rsync: 2 running, 25% of one processor, 7125 MB", "Core's own disk copy: copying"]),
  });
  for (let i = 0; i < 8; i++) {
    now += 30_000;
    hostLast = now;
    hostSince ??= now;
    dock = { at: now, quietSince: (dock as { quietSince: number | null } | null)?.quietSince ?? now };
    h.step();
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(taken, 1, 'one snapshot per stretch, not one per look');
  const kept = store.get('host.silent') as { mac?: string[] }[];
  assert.deepEqual(kept.at(-1)?.mac?.[1], 'OrbStack Helper: 202% of one processor, 3410 MB');
  const lines = h.lines().join('\n');
  assert.match(lines, /not over[^\n]*\n    at its start: memory free: 87%; OrbStack Helper: 202% of one processor, 3410 MB; rsync: 2 running/);
});

test("the Mac's snapshot at a silence reads OrbStack's program, the copies and the memory in figures only (the real programs, within their limits)", async () => {
  const { silenceSnapshot, snapshotLines } = await import('../src/system/hostsilent.ts');
  const lines = snapshotLines({
    load: [4.8, 4.5, 3.9],
    cpus: 8,
    ps: ' 201.5 3149824 /Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper\n 19.7 2048 rsync\n  9.0 7296000 rsync\n  1.3 121856 /Users/someone/CineHarbor/runtime/CineHarbor\n',
    pressure: 'System-wide memory free percentage: 54%',
    swap: 'total = 2048.00M  used = 1167.69M  free = 880.31M  (encrypted)',
    vmstat: 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      12000.\nPages occupied by compressor:     360000.\n',
    copying: 'a title',
  });
  assert.deepEqual(lines, [
    'load average 4.8 4.5 3.9 (8 processors)',
    'memory free: 54%',
    'compressed: 5.9 GB',
    'swap used: 1167.69M of 2048.00M',
    'OrbStack Helper: 202% of one processor, 3076 MB resident',
    'rsync: 2 running, 29% of one processor, 7127 MB resident',
    "Core's own disk copy: copying a title",
  ]);
  assert.ok(!lines.join(' ').includes('someone'), 'no user folder or name');
  // On Docker Desktop its own programs are read in their place.
  const dd = snapshotLines({
    load: [1, 1, 1],
    cpus: 8,
    ps: ' 120.0 1048576 /Applications/Docker.app/Contents/MacOS/com.docker.backend\n 80.5 2097152 /System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine\n 201.5 3149824 /x/OrbStack Helper\n',
    pressure: null,
    swap: null,
    vmstat: null,
    copying: null,
    host: 'docker-desktop',
  });
  assert.equal(dd[4], "Docker Desktop's back end and virtual machine: 201% of one processor, 3072 MB resident");
  // The real programs: on a Mac every figure, elsewhere what can be read; never a throw, and within its limits.
  const t0 = Date.now();
  const real = await silenceSnapshot(() => null);
  assert.ok(Date.now() - t0 < 12_000);
  assert.match(real[0], /^load average /);
  assert.ok(real.some((l) => l.startsWith('OrbStack Helper: ')));
  assert.ok(real.includes("Core's own disk copy: none"));
});

test("the host's page silent for five minutes is said even while docker answers: its network can hang with docker up (1 December 2026)", () => {
  const x = world();
  x.w.host = false;
  x.looks(10); // four and a half minutes
  assert.deepEqual(x.said(), { state: 'answers' }, 'a short stall is not said');
  x.looks(2); // five and a half
  const said = x.said();
  assert.equal(said.state, 'silent');
  assert.equal(said.state === 'silent' && clock(said.since), '02:00');
  // Its first answer ends it.
  x.w.host = true;
  x.looks(1);
  assert.deepEqual(x.said(), { state: 'answers' });
  // Nothing listening is still an answer, however long.
  const refused = world();
  refused.w.host = 'refused';
  refused.looks(20);
  assert.deepEqual(refused.said(), { state: 'answers' });
});
