// Which Plex player is which TV, when a TV is turned on to play: a title must never go to another TV.
// Nothing leaves this machine: TV "a" is a fake LG TV on a loopback address, port 3000 (Plex in front, on
// unless a test turns it off; opening Plex turns it on), TV "b" one on the next address (off unless a test
// turns it on), every UDP send (Wake-on-LAN, "who is there?") is swallowed, Plex is a fake with only the
// methods used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { WebSocketServer } from 'ws';
import { playOnTv, stopRelay, turningOn, type TvRecord } from '../src/tv/tvs.ts';
import { HttpError } from '../src/engines/http.ts';

class MemState {
  m = new Map<string, string>();
  get<T>(k: string): T | null {
    const v = this.m.get(k);
    return v == null ? null : (JSON.parse(v) as T);
  }
  set(k: string, v: unknown) {
    this.m.set(k, JSON.stringify(v));
  }
}

// A TV's port is fixed (3000), so the two fake TVs are told apart by their address. Each test run takes two
// loopback addresses of its own, by its process number: several checkouts of this repository run their tests
// side by side, and with one shared address a run answered another run's TV ("on" where this one said "off").
const net = `127.${1 + ((process.pid >> 8) % 254)}.${process.pid & 255}`;
const TV_A = `${net}.1`;
const TV_B = `${net}.2`;

const power = { a: true, b: false };
const tvs: WebSocketServer[] = [];
function fakeTv(host: string, on: () => boolean, onLaunch: () => void = () => {}) {
  const s = new WebSocketServer({ host, port: 3000 });
  s.on('connection', (ws) => {
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'register') return ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'k' } }));
      if (/launch/.test(m.uri)) onLaunch();
      ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, state: on() ? 'Active' : 'Standby', appId: 'cdp-30' } }));
    });
  });
  tvs.push(s);
}
before(() => {
  (dgram.Socket.prototype as unknown as { send: (...a: unknown[]) => void }).send = function (...a: unknown[]) {
    const cb = a.find((x) => typeof x === 'function') as ((e: null) => void) | undefined;
    if (cb) setImmediate(() => cb(null));
  };
  fakeTv(TV_A, () => power.a, () => (power.a = true));
  fakeTv(TV_B, () => power.b);
});
after(() => tvs.forEach((s) => s.close()));

/**
 * Lets a play that is waking the TV look a few rounds (until `enough` says so, at most 10 s), then
 * moves the clock past its 2-minute wait.
 */
async function runOut<T>(job: Promise<T>, enough: () => boolean = () => false): Promise<T> {
  const t0 = Date.now();
  let done = false;
  void job.finally(() => (done = true)).catch(() => {});
  while (!done && !enough() && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
  const real = Date.now;
  Date.now = () => real() + 200_000;
  try {
    return await job;
  } finally {
    Date.now = real;
  }
}

test("waking a TV never sends its title to the same-model twin's player it was just found not to own", async () => {
  const state = new MemState();
  // A holds an old link to B's player (both the same model). A is off; B shows Plex and streams.
  state.set('tvs', [
    { id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k', playerId: 'PB' },
    { id: 'b', ip: TV_B, model: 'OLED55C45LA', clientKey: 'k' },
  ] satisfies TvRecord[]);
  const PB = { id: 'PB', name: 'LG OLED55C45LA.BBB', product: 'Plex for LG', address: '192.168.0.2' };
  const playOn: string[] = [];
  const logs: string[] = [];
  const plex = {
    playOn: async (id: string) => void playOn.push(id),
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [PB],
    raw: async (p: string) => (p === '/status/sessions' ? { MediaContainer: { Metadata: [{ Player: { machineIdentifier: 'PB', address: TV_B } }] } } : { MediaContainer: {} }),
    playerTimeline: async () => ({ state: 'playing', time: 600_000, duration: 3_000_000, ratingKey: 'what-b-plays' }),
    playerCommand: async () => {},
    reportTimeline: async () => {},
    machineId: async () => 'srv',
  };
  // A's own Plex never shows up here.
  const r = await runOut(playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', (m) => logs.push(m)).catch((e: Error) => e.message));
  stopRelay('PB');
  assert.ok(logs.some((l) => /belongs to/.test(l)), logs.join('\n'));
  assert.deepEqual(playOn, [], `the title went to B's player (${JSON.stringify(r)})`);
  assert.equal(state.get<TvRecord[]>('tvs')!.find((t) => t.id === 'a')!.playerId, undefined);
  assert.equal(state.get<TvRecord[]>('tvs')!.find((t) => t.id === 'b')!.playerId, 'PB');
});

test("waking a TV never takes another TV's linked player that shows up first as its own", async () => {
  const state = new MemState();
  // Two paired TVs of different models, both off at the tap (Plex lists no player). B's player is known.
  state.set('tvs', [
    { id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k' },
    { id: 'b', ip: TV_B, model: 'OLED65G4XYZ', clientKey: 'k', playerId: 'PB' },
  ] satisfies TvRecord[]);
  const PB = { id: 'PB', name: 'LG OLED65G4XYZ.BBB', product: 'Plex for LG', address: '192.168.0.2' };
  let n = 0;
  const playOn: string[] = [];
  const plex = {
    playOn: async (id: string) => void playOn.push(id),
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    // Nothing listed at the tap; B (turned on by hand meanwhile) registers before A does.
    players: async () => (n++ === 0 ? [] : [PB]),
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    playerCommand: async () => {},
    reportTimeline: async () => {},
    machineId: async () => 'srv',
  };
  const r = await runOut(playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', () => {}).catch((e: Error) => e.message));
  stopRelay('PB');
  assert.deepEqual(playOn, [], `A's title was sent to B's player (${JSON.stringify(r)})`);
  assert.equal(state.get<TvRecord[]>('tvs')!.find((t) => t.id === 'b')!.playerId, 'PB');
});

test("waking a TV still takes its own new Plex player, when no other TV owns it", async () => {
  const state = new MemState();
  state.set('tvs', [
    { id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k' },
    { id: 'b', ip: TV_B, model: 'OLED65G4XYZ', clientKey: 'k', playerId: 'PB' },
  ] satisfies TvRecord[]);
  const PA = { id: 'PA', name: 'LG OLED55C45LA.AAA', product: 'Plex for LG', address: '192.168.0.2' };
  let n = 0;
  const playOn: string[] = [];
  const plex = {
    playOn: async (id: string) => void playOn.push(id),
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => (n++ === 0 ? [] : [PA]),
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    playerCommand: async () => {},
    reportTimeline: async () => {},
    machineId: async () => 'srv',
  };
  const r = await runOut(playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', () => {}).catch((e: Error) => e.message));
  stopRelay('PA');
  assert.deepEqual(r, { name: 'OLED55C45LA', woke: true, player: 'PA' });
  assert.deepEqual(playOn, ['PA']);
  assert.equal(state.get<TvRecord[]>('tvs')!.find((t) => t.id === 'a')!.playerId, 'PA');
});

test('a TV that is off, with its own player still listed, is woken and plays there, even when its same-model twin shows Plex', async () => {
  const { resolvePlayerTv } = await import('../src/tv/identify.ts');
  const state = new MemState();
  // A and B: same model, each linked to its own player. A is off, but Plex still lists PA (it does for
  // a while after a TV goes off). B is on the Plex menu. "Who is there?" gets no answer.
  state.set('tvs', [
    { id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k', playerId: 'PA' },
    { id: 'b', ip: TV_B, model: 'OLED55C45LA', clientKey: 'k', playerId: 'PB' },
  ] satisfies TvRecord[]);
  power.a = false;
  power.b = true;
  const PA = { id: 'PA', name: 'LG OLED55C45LA.AAA', product: 'Plex for LG', address: '192.168.0.11' };
  const PB = { id: 'PB', name: 'LG OLED55C45LA.BBB', product: 'Plex for LG', address: '192.168.0.12' };
  const playOn: string[] = [];
  const plex = {
    // A answers only once it is on again.
    playOn: async (id: string) => {
      if (id === 'PA' && !power.a) throw new HttpError(500, 'unreachable', '/player');
      playOn.push(id);
    },
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [PA, PB],
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async (id: string) => {
      if (id === 'PA' && !power.a) throw new HttpError(500, 'unreachable', '/player');
      return null;
    },
    playerCommand: async () => {},
    reportTimeline: async () => {},
    machineId: async () => 'srv',
  };
  try {
    const r = await runOut(playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', () => {}).catch((e: Error) => e.message), () => playOn.length > 0);
    stopRelay('PA');
    stopRelay('PB');
    assert.deepEqual(r, { name: 'OLED55C45LA', woke: true, player: 'PA' });
    assert.deepEqual(playOn, ['PA']);
    // Nothing got crossed: each TV keeps its own player, also after the watcher looks at PB again.
    await resolvePlayerTv(state as never, 'PB', true, false, plex as never);
    assert.deepEqual(state.get<TvRecord[]>('tvs')!.map((t) => [t.id, t.playerId]), [['a', 'PA'], ['b', 'PB']]);
  } finally {
    power.a = true;
    power.b = false;
  }
});

test('a phone playing in the Plex app is never linked to the paired TV that shows the Plex menu', async () => {
  const { nowPlaying } = await import('../src/tv/remote.ts');
  const state = new MemState();
  // TV A (on, Plex in front) was just paired: no player linked yet.
  state.set('tvs', [{ id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k' }] satisfies TvRecord[]);
  const phone = { id: 'PHONE', name: 'Pixel 8', product: 'Plex for Android (Mobile)', address: '192.168.0.77' };
  const plex = {
    players: async () => [phone],
    raw: async (path: string) => {
      if (path === '/status/sessions')
        return { MediaContainer: { Metadata: [{ ratingKey: '55', viewOffset: 600_000, duration: 3_000_000, Player: { machineIdentifier: 'PHONE', state: 'playing', address: '192.168.0.77' } }] } };
      if (path.startsWith('/library/metadata/55')) return { MediaContainer: { Metadata: [{ ratingKey: '55', type: 'movie', title: 'Film', duration: 3_000_000 }] } };
      return { MediaContainer: {} };
    },
    playerTimeline: async () => null,
  };
  const list = await nowPlaying(plex as never, state as never);
  assert.equal(state.get<TvRecord[]>('tvs')![0].playerId, undefined);
  assert.deepEqual(list.map((x) => [x.tv, x.canPower]), [['plex:PHONE', false]]);
  // Asked directly (as before volume or power), the answer is the same: not a TV.
  const { resolvePlayerTv } = await import('../src/tv/identify.ts');
  assert.equal(await resolvePlayerTv(state as never, 'PHONE', true, false, plex as never), null);
  assert.equal(state.get<TvRecord[]>('tvs')![0].playerId, undefined);
});

test('a play that has to turn the TV on says so as soon as it starts turning it on, long before it ends; a second tap that joins it is told the same', async () => {
  const state = new MemState();
  // One paired TV with Plex not open: no player of its own is listed, now or later.
  state.set('tvs', [{ id: 'a', ip: TV_A, model: 'OLED55C45LA', clientKey: 'k' }] satisfies TvRecord[]);
  const plex = {
    playOn: async () => {},
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [],
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    machineId: async () => 'srv',
  };
  const t0 = Date.now();
  const job = playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', () => {});
  const joined = playOnTv(state as never, plex as never, 'lg:a', 'title-for-a', 'srv', () => {});
  let ended = false;
  void job.catch(() => {}).finally(() => (ended = true));
  await Promise.all([turningOn('lg:a', job), turningOn('lg:a', joined)]);
  assert.ok(Date.now() - t0 < 5_000, `said after ${Date.now() - t0} ms`);
  assert.equal(ended, false, 'the play itself is still on its way');
  // A play that is not the one on its way to this TV is never told so.
  const other = Promise.resolve({ name: 'x', woke: false });
  assert.equal(await Promise.race([turningOn('lg:a', other).then(() => 'said'), new Promise((r) => setTimeout(() => r('silent'), 50))]), 'silent');
  assert.equal(await runOut(job.catch((e: Error) => e.message)), 'plex_did_not_start');
});

test('a play that goes straight to an open player never says it is turning the TV on', async () => {
  const state = new MemState();
  // (Listed with the address it reaches the server at: the play needs one to hand to the player.)
  const P = { id: 'PX', name: 'Study TV', product: 'Plex HTPC', address: [10, 0, 0, 9].join('.') };
  const plex = {
    playOn: async () => {},
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    reportTimeline: async () => {},
    playerCommand: async () => {},
    machineId: async () => 'srv',
  };
  const job = playOnTv(state as never, plex as never, 'plex:PX', 'a-title', 'srv', () => {});
  const said = turningOn('plex:PX', job).then(() => 'said');
  assert.deepEqual(await job, { name: 'Study TV', woke: false, player: 'PX' });
  stopRelay('PX');
  assert.equal(await Promise.race([said, new Promise((r) => setTimeout(() => r('silent'), 50))]), 'silent');
});

test('a play told to give up (the self-test past its limit) sends nothing to the TV, even when the TV wakes up after', async () => {
  const state = new MemState();
  state.set('tvs', [{ id: 'b', ip: TV_B, model: 'OLED65G4XYZ', clientKey: 'k' }] satisfies TvRecord[]);
  const PB = { id: 'PB', name: 'LG OLED65G4XYZ.BBB', product: 'Plex for LG', address: '192.168.0.2' };
  const playOn: string[] = [];
  const ac = new AbortController();
  let n = 0;
  const plex = {
    playOn: async (id: string) => void playOn.push(id),
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    // The TV's Plex shows up only after the play was told to give up.
    players: async () => (ac.signal.aborted && n++ > 0 ? [PB] : []),
    raw: async () => ({ MediaContainer: {} }),
    playerTimeline: async () => null,
    playerCommand: async () => {},
    reportTimeline: async () => {},
    machineId: async () => 'srv',
  };
  const job = playOnTv(state as never, plex as never, 'lg:b', 'title-for-b', 'srv', () => {}, { signal: ac.signal });
  setTimeout(() => {
    ac.abort();
    power.b = true;
  }, 300);
  const r = await runOut(job.catch((e: Error) => e.message), () => n > 2);
  power.b = false;
  stopRelay('PB');
  assert.deepEqual(playOn, [], `sent after it was told to give up (${JSON.stringify(r)})`);
});
