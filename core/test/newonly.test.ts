import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, isNewRecord } from '../src/engines/newonly.ts';

const now = Date.parse('2026-11-04T12:00:00Z');
const daysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString();

test('isNewRecord: recent episodes and this/last year movies', () => {
  assert.equal(isNewRecord({ episode: { airDateUtc: daysAgo(3) } }, now), true);
  assert.equal(isNewRecord({ episode: { airDateUtc: daysAgo(400) } }, now), false);
  assert.equal(isNewRecord({ movie: { year: 2025 } }, now), true);
  assert.equal(isNewRecord({ movie: { year: 2004 } }, now), false);
});

const raceSetup = async () => {
  const { NewOnly } = await import('../src/engines/newonly.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  let release: () => void = () => {};
  const stopped: string[] = [];
  const old = { id: 1, downloadId: 'OLD', seriesId: 1, episode: { airDateUtc: '2001-01-01T00:00:00Z' }, protocol: 'torrent', indexer: 'x' };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      sonarr: { get: async () => { await new Promise<void>((r) => (release = r)); return { records: [old] }; } },
      radarr: { get: async () => ({ records: [] }) },
      qbit: {
        torrents: async () => [{ hash: 'OLD', state: 'downloading', progress: 0.2 }],
        stopTorrents: async (h: string[]) => void stopped.push(...h),
        startTorrents: async () => {},
      },
    }),
  };
  const n = new NewOnly(stack as never, state as never, () => {});
  return { n, state, stopped, release: () => release() };
};

test('new-only: turning the mode off during a check is not undone by the check', async () => {
  const { n, state, stopped, release } = await raceSetup();
  state.set('downloads.newOnly', { at: 't1', mode: 'new', held: [], allow: [] });
  const t = n.tick();
  await new Promise((r) => setTimeout(r, 5));
  state.set('downloads.newOnly', null); // the user turned it off meanwhile
  release();
  await t;
  assert.equal(state.get('downloads.newOnly'), null);
  assert.deepEqual(stopped, []);
});

test('new-only: "Download now" pressed during a check is not stopped again', async () => {
  const { n, state, stopped, release } = await raceSetup();
  state.set('downloads.newOnly', { at: 't1', mode: 'new', held: [], allow: [] });
  const t = n.tick();
  await new Promise((r) => setTimeout(r, 5));
  state.set('downloads.newOnly', { at: 't1', mode: 'new', held: [], allow: ['old'] });
  release();
  await t;
  assert.deepEqual(stopped, []);
  assert.deepEqual((state.get('downloads.newOnly') as { allow: string[] }).allow, ['old']);
});

// A held download that is forgotten while still stopped is stopped for good: no round, resume or screen
// starts a single torrent that is on no list.
// Each setup has hashes of its own: `fromSite` remembers its answer per hash for the whole file, and a test
// that shared one would skip the trackers read.
let setups = 0;
const heldSetup = async () => {
  const { NewOnly } = await import('../src/engines/newonly.ts');
  const mem = new Map<string, unknown>();
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const OLD = `OLD${++setups}`;
  const NEW = `NEW${setups}`;
  const t = [
    { hash: OLD, state: 'downloading', progress: 0.3 },
    { hash: NEW, state: 'downloading', progress: 0.3 },
  ];
  const ctl = { torrentsFail: false, startFail: false, gate: null as Promise<void> | null, dockerGate: null as Promise<void> | null };
  const tv = [
    { downloadId: OLD, seriesId: 1, episodeId: 11, episode: { airDateUtc: '2001-01-01T00:00:00Z' } },
    { downloadId: NEW, seriesId: 2, episodeId: 22, episode: { airDateUtc: new Date().toISOString() } },
  ];
  const stack = {
    status: async () => {
      if (ctl.dockerGate) await ctl.dockerGate; // Docker can take minutes to say how the engines are
      return { phase: 'ready' };
    },
    engines: () => ({
      sonarr: { get: async () => ({ records: tv }) },
      radarr: { get: async () => ({ records: [] }) },
      qbit: {
        torrents: async () => {
          if (ctl.torrentsFail) throw new Error('qBittorrent not answering (VPN restarting)');
          return t.map((x) => ({ ...x }));
        },
        trackers: async () => ['udp://tracker.opentrackr.org:1337/announce'],
        stopTorrents: async (h: string[]) => {
          if (ctl.gate) await ctl.gate; // the stop call takes a while (up to 30 s)
          for (const x of t) if (h.includes(x.hash)) x.state = 'stoppedDL';
        },
        startTorrents: async (h: string[]) => {
          if (ctl.startFail) throw new Error('timeout');
          for (const x of t) if (h.includes(x.hash)) x.state = 'downloading';
        },
      },
    }),
  };
  const n = new NewOnly(stack as never, state as never, () => {});
  return { n, t, tv, ctl, state, mem, OLD, old: OLD.toLowerCase() };
};

test('new-only: turning the mode off while qBittorrent does not answer keeps the waiting downloads listed, and they start later', async () => {
  const { n, t, ctl, state, old } = await heldSetup();
  await n.enable('new');
  assert.equal(t[0].state, 'stoppedDL');
  ctl.torrentsFail = true;
  await assert.rejects(n.disable()); // the owner picks "all": the screen says it did not work
  ctl.torrentsFail = false;
  await n.tick();
  assert.deepEqual(state.get<{ held: string[] }>('downloads.newOnly')?.held, [old], 'old download left stopped with the mode off and no list that will start it');
  await n.disable(); // tried again once qBittorrent answers
  assert.equal(t[0].state, 'downloading');
  assert.equal(state.get('downloads.newOnly'), null);
});

test('new-only: a waiting download that became allowed is started by a later round when the first start fails', async () => {
  const { n, t, ctl, mem } = await heldSetup();
  await n.enable('new');
  mem.set('priority.requested', [{ kind: 'episode', id: 11, at: Date.now() }]); // asked for by hand
  ctl.startFail = true;
  await n.tick();
  ctl.startFail = false;
  await n.tick();
  assert.equal(t[0].state, 'downloading', 'allowed download still stopped: dropped from the waiting list before its start worked');
});

test('new-only: "Download now" while qBittorrent does not answer is started by a later round', async () => {
  const { n, t, ctl, OLD, old } = await heldSetup();
  await n.enable('new');
  assert.deepEqual(n.held(), [old]);
  ctl.startFail = true;
  await n.allow(OLD);
  ctl.startFail = false;
  await n.tick();
  assert.equal(t[0].state, 'downloading', 'allowed by hand but still stopped: off the waiting list, no later round starts it');
  assert.deepEqual(n.held(), []);
});

test('new-only: a waiting download stays listed while Sonarr answers an empty queue (just restarted), and mode off starts it', async () => {
  const { n, t, tv, state, old } = await heldSetup();
  await n.enable('new');
  assert.equal(t[0].state, 'stoppedDL');
  // Sonarr just restarted: its queue answers, but with nothing in it yet (or more than 1000 records).
  const records = tv.splice(0);
  await n.tick();
  assert.deepEqual(n.held(), [old], 'dropped from the waiting list while still stopped');
  tv.push(...records);
  await n.disable(); // the owner picks "all" before a round lists it again
  assert.equal(state.get('downloads.newOnly'), null);
  assert.equal(t[0].state, 'downloading', 'left stopped with the mode off');
});

test('new-only: "Download now" and mode off answer at once while a round waits for Docker', async () => {
  const { n, t, ctl, state, OLD } = await heldSetup();
  await n.enable('new'); // OLD waits
  assert.equal(t[0].state, 'stoppedDL');
  let open!: () => void;
  ctl.dockerGate = new Promise<void>((r) => (open = r));
  const round = n.tick(); // the 30-second round, stuck on Docker
  await new Promise((r) => setTimeout(r, 10));
  const inTime = <R>(p: Promise<R>) => Promise.race([p.then(() => 'answered'), new Promise((r) => setTimeout(() => r('still waiting'), 200))]);
  assert.equal(await inTime(n.allow(OLD)), 'answered', '"Download now" waited behind a round that waits for Docker');
  assert.equal(t[0].state, 'downloading');
  assert.equal(await inTime(n.disable()), 'answered', 'mode off waited behind a round that waits for Docker');
  assert.equal(state.get('downloads.newOnly'), null);
  open();
  assert.equal(await round, 0, 'the round that waited does nothing once the mode is off');
  assert.deepEqual(t.map((x) => x.state), ['downloading', 'downloading']);
});

// After 0.9.239's gate (G1): the round asks trackers between its list and its stop, and the rows move on meanwhile.
const freshSetup = async (h: string) => {
  const { NewOnly } = await import('../src/engines/newonly.ts');
  const mem = new Map<string, unknown>([['downloads.newOnly', { at: 't0', mode: 'new', held: [], allow: [] }]]);
  const state = { get: <T>(k: string) => (mem.get(k) as T) ?? null, set: (k: string, v: unknown) => void mem.set(k, v) };
  const stoppedAs: string[] = [];
  // An old public download whose row names no tracker: the round asks its trackers.
  const row = { hash: h, state: 'downloading', progress: 0.999, tracker: '' };
  const w = { during: () => {}, listFails: false, row, stoppedAs, mem };
  const stack = {
    status: async () => ({ phase: 'ready' }),
    engines: () => ({
      sonarr: { get: async () => ({ records: [] }) },
      radarr: { get: async () => ({ records: [{ downloadId: h, movieId: 61, movie: { year: 1994 } }] }) },
      qbit: {
        torrents: async () => {
          if (w.listFails) throw new Error('qbit_timeout');
          return [{ ...row }];
        },
        trackers: async () => {
          w.during();
          return ['udp://open.example:1337/announce'];
        },
        stopTorrents: async (x: string[]) => void (x.includes(h) && stoppedAs.push(`${h.slice(0, 6)} ${row.state} ${row.progress}`)),
        startTorrents: async () => {},
      },
    }),
  };
  return { n: new NewOnly(stack as never, state as never, () => {}), w };
};
