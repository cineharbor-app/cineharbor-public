// The watcher's question about a TV that is off, without a storm inside Plex. Nov 15: with a TV off, one second of
// Plex's log held hundreds of "what does this player play" requests from Plex to itself, each answered 500, while
// the watcher asked every 30 s. Only the watcher's question about a player nobody follows is held back; a followed
// TV and an owner's tap ask as ever. Plex is a stand-in (a small HTTP server, or an object with only the methods
// used); every name and address is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlexClient } from '../src/plex/plex.ts';
import { HttpError } from '../src/engines/http.ts';
import { forgetHolds, heldBack, playSent, HOLD_STEPS_MS } from '../src/tv/playerpoll.ts';
import { startTvWatcher, watchRound } from '../src/tv/watcher.ts';
import { relayProgress, stopRelay, isFollowing, playingNow } from '../src/tv/relay.ts';

const LOCAL = [127, 0, 0, 1].join('.');
const HOME_B = [10, 0, 0, 23].join('.');
const MIN = 60_000;
const playing = { state: 'playing', time: 600_000, duration: 3_000_000, ratingKey: '55' };
const refused = () => new HttpError(500, 'made-up refusal', '/player/timeline/poll');
const memState = () => {
  const m = new Map<string, unknown>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: unknown) => void m.set(k, v) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TV = { id: 'TV1', name: 'Den TV', product: 'Plex HTPC', address: HOME_B };

/** Plex for the watcher: its players, its sessions, and what each player answers. */
function watchedPlex(o: { players?: unknown[]; sessions?: () => unknown; timeline?: (id: string) => Promise<unknown> }) {
  const asked: string[] = [];
  return {
    asked,
    players: async () => o.players ?? [TV],
    raw: async (p: string) => {
      if (p !== '/status/sessions') return { MediaContainer: {} };
      const s = o.sessions ? o.sessions() : { MediaContainer: {} };
      if (s === null) throw new Error('made-up failure');
      return s;
    },
    playerTimeline: async (id: string) => {
      asked.push(id);
      return o.timeline ? o.timeline(id) : null;
    },
    reportTimeline: async () => {},
    playerCommand: async () => {},
  };
}

/** The watcher's rounds every 30 s from `from` to `to` (ms); the times (in minutes) at which Plex was asked. */
async function rounds(plex: ReturnType<typeof watchedPlex>, state: unknown, from: number, to: number): Promise<number[]> {
  const at: number[] = [];
  for (let t = from; t <= to; t += 30_000) {
    const before = plex.asked.length;
    await watchRound(plex as never, state as never, () => {}, () => t);
    if (plex.asked.length > before) at.push(t / MIN);
  }
  return at;
}

test('a TV that is off and answers 500 is asked at once, then after 5 minutes, then after 15, then once an hour: never every 30 seconds', async () => {
  forgetHolds();
  const plex = watchedPlex({ timeline: async () => Promise.reject(refused()) });
  assert.deepEqual(await rounds(plex, memState(), 0, 4 * 60 * MIN), [0, 5, 20, 80, 140, 200]);
  assert.deepEqual(HOLD_STEPS_MS, [5 * MIN, 15 * MIN, 60 * MIN]);
});

test('only a 500 holds the watcher back: a player that times out, or says nothing plays, is asked at every round', async () => {
  forgetHolds();
  const slow = watchedPlex({ timeline: async () => Promise.reject(new Error('made-up timeout')) });
  assert.deepEqual(await rounds(slow, memState(), 0, 2 * MIN), [0, 0.5, 1, 1.5, 2]);
  const idle = watchedPlex({ timeline: async () => null });
  assert.deepEqual(await rounds(idle, memState(), 0, MIN), [0, 0.5, 1]);
});

test('a good answer ends a hold: the next 500 after it is the first again (5 minutes), not the second (15)', async () => {
  forgetHolds();
  let off = true;
  const plex = watchedPlex({ timeline: async () => (off ? Promise.reject(refused()) : null) });
  const state = memState();
  assert.deepEqual(await rounds(plex, state, 0, 4.5 * MIN), [0]);
  // The TV is on again (Plex open, nothing playing) when the watcher asks at 5 minutes: asked at every round from then.
  off = false;
  assert.deepEqual(await rounds(plex, state, 5 * MIN, 6 * MIN), [5, 5.5, 6]);
  assert.equal(heldBack('TV1', 6 * MIN), false);
  // Off again: the first 500 holds for 5 minutes, as the first one did.
  off = true;
  assert.deepEqual(await rounds(plex, state, 6.5 * MIN, 30 * MIN), [6.5, 11.5, 26.5]);
});

test('a hold ends when Core itself sends a play to the player, and when the sessions show the player playing; a sessions read that failed changes nothing', async () => {
  forgetHolds();
  let sessions: unknown = { MediaContainer: {} };
  const plex = watchedPlex({ timeline: async () => Promise.reject(refused()), sessions: () => sessions });
  const state = memState();
  assert.deepEqual(await rounds(plex, state, 0, MIN), [0]);
  // A play goes out to it: the watcher asks at its next round.
  playSent('TV1');
  assert.deepEqual(await rounds(plex, state, 1.5 * MIN, 2 * MIN), [1.5]);
  // The sessions could not be read: still held.
  sessions = null;
  assert.deepEqual(await rounds(plex, state, 2.5 * MIN, 3 * MIN), []);
  // Another player plays: still held.
  sessions = { MediaContainer: { Metadata: [{ ratingKey: '99', Player: { machineIdentifier: 'SOMEONE-ELSE' } }] } };
  assert.deepEqual(await rounds(plex, state, 3.5 * MIN, 4 * MIN), []);
  // The sessions show this player playing (its own entry, or the one Core's progress reports left): asked at once.
  sessions = { MediaContainer: { Metadata: [{ ratingKey: '55', Player: { machineIdentifier: 'cineharbor-tv-TV1' } }] } };
  assert.deepEqual(await rounds(plex, state, 4.5 * MIN, 4.5 * MIN), [4.5]);
});

test('a 500 for a player that is followed changes nothing: its relay asks on as ever, and the watcher is not held back for it afterwards', async () => {
  forgetHolds();
  let asks = 0;
  const reads: (object | 'refused')[] = [playing, 'refused', playing, 'refused', playing, playing];
  const plex = {
    ...watchedPlex({}),
    playerTimeline: async () => {
      asks++;
      const r = reads.length ? reads.shift()! : playing;
      if (r === 'refused') throw refused();
      return r;
    },
  };
  const logs: string[] = [];
  relayProgress(plex as never, 'TV1', 'Den TV', (m) => void logs.push(m), 5);
  await sleep(150);
  try {
    assert.ok(isFollowing('TV1'), 'the relay went on');
    assert.ok(asks >= 6, `asks: ${asks}`);
    assert.equal(heldBack('TV1'), false);
  } finally {
    stopRelay('TV1');
  }
  // An owner's tap asks whatever was answered before.
  const before = asks;
  assert.equal(await playingNow(plex as never, 'TV1', '55', 1, 0), true);
  assert.equal(asks, before + 1);
});

test('an owner\'s tap asks about a player the watcher is held back for: the hold never answers in its place', async () => {
  forgetHolds();
  let off = true;
  const plex = watchedPlex({ timeline: async () => (off ? Promise.reject(refused()) : playing) });
  await watchRound(plex as never, memState() as never, () => {}, () => 0);
  assert.equal(heldBack('TV1', 1_000), true);
  // The TV came on and plays the title: the second tap's "does it already play this?" reaches Plex.
  off = false;
  assert.equal(await playingNow(plex as never, 'TV1', '55', 1, 0), true);
  assert.deepEqual(plex.asked, ['TV1', 'TV1']);
});

test('after a relay ends on reads that timed out, the TV plays on and the watcher follows it again at its next round', async () => {
  forgetHolds();
  let silent = false;
  const plex = watchedPlex({ timeline: async () => (silent ? Promise.reject(new Error('made-up timeout')) : playing) });
  relayProgress(plex as never, 'TV1', 'Den TV', () => {}, 5);
  await sleep(40);
  assert.ok(isFollowing('TV1'));
  // Six failed reads in a row: the relay ends.
  silent = true;
  await sleep(150);
  assert.equal(isFollowing('TV1'), false, 'the relay ended');
  silent = false;
  try {
    await watchRound(plex as never, memState() as never);
    assert.ok(isFollowing('TV1'), 'the watcher follows it again');
  } finally {
    stopRelay('TV1');
  }
});

test('after a Core restart the watcher asks every listed player and follows the one that plays, whatever the sessions say: empty, not read, or only another player', async () => {
  for (const sessions of [{ MediaContainer: {} }, null, { MediaContainer: { Metadata: [{ ratingKey: '99', Player: { machineIdentifier: 'SOMEONE-ELSE' } }] } }]) {
    forgetHolds();
    // The player is listed at the Mac's own address, as Plex lists a TV's app.
    const plex = watchedPlex({ players: [{ ...TV, address: LOCAL, port: 32400 }], sessions: () => sessions, timeline: async () => playing });
    try {
      await watchRound(plex as never, memState() as never);
      assert.deepEqual(plex.asked, ['TV1'], JSON.stringify(sessions));
      assert.ok(isFollowing('TV1'), JSON.stringify(sessions));
    } finally {
      stopRelay('TV1');
    }
  }
});

test("the watcher's rounds never overlap: a round that is still waiting for Plex keeps the next ones from starting", async () => {
  forgetHolds();
  let open = 0;
  let most = 0;
  let rounds = 0;
  const plex = {
    players: async () => {
      rounds++;
      most = Math.max(most, ++open);
      await sleep(80);
      open--;
      return [];
    },
  };
  const stop = startTvWatcher(() => plex as never, memState() as never, () => {}, 10, 0);
  await sleep(200);
  stop();
  await sleep(100);
  assert.equal(most, 1);
  assert.ok(rounds >= 2 && rounds <= 4, `rounds: ${rounds}`);
});

test('a round of the watcher that throws does not keep the next ones from starting', async () => {
  forgetHolds();
  let rounds = 0;
  const plex = { players: async () => (rounds++, [TV]), raw: async () => ({ MediaContainer: {} }), playerTimeline: async () => null };
  // The saved state cannot be read (a full disk): every round throws.
  const broken = {
    get: () => {
      throw new Error('made-up failure of the saved state');
    },
    set: () => {},
  };
  const stop = startTvWatcher(() => plex as never, broken as never, () => {}, 10, 0);
  await sleep(120);
  stop();
  assert.ok(rounds >= 3, `rounds: ${rounds}`);
});

test('a round of the watcher that has not ended after its time limit no longer keeps the next ones from starting, and that is logged once', async () => {
  forgetHolds();
  let rounds = 0;
  const plex = {
    // The first look never ends; the later ones do.
    players: () => (++rounds === 1 ? new Promise(() => {}) : Promise.resolve([])),
  };
  const logs: string[] = [];
  const stop = startTvWatcher(() => plex as never, memState() as never, (m) => void logs.push(m), 10, 0, 60);
  await sleep(40);
  assert.equal(rounds, 1, 'within the limit the stuck round still holds the next ones');
  await sleep(160);
  stop();
  assert.ok(rounds >= 3, `rounds: ${rounds}`);
  // (Said once, with the limit in seconds: 90 s as Core runs it.)
  assert.equal(logs.length, 1, logs.join('\n'));
  assert.match(logs[0], /^Watch on TV: a look at the players did not end in \d+ s$/);
});

test('a player that refuses the question (400) is subscribed to and asked again, as before; what is known about that subscription is said in the documents', async () => {
  const asked: string[] = [];
  let subscribed = false;
  const server = http.createServer((req, res) => {
    asked.push((req.url ?? '').replace(/commandID=\d+/, 'commandID=N'));
    res.setHeader('content-type', 'application/json');
    if (/subscribe/.test(req.url ?? '')) {
      subscribed = true;
      return void res.end('{}');
    }
    if (!subscribed) {
      res.statusCode = 400;
      return void res.end('made-up refusal');
    }
    res.end(JSON.stringify({ MediaContainer: { Timeline: [{ type: 'video', state: 'playing', time: 600000, duration: 3000000, ratingKey: '55' }] } }));
  });
  await new Promise<void>((r) => server.listen(0, LOCAL, r));
  try {
    const plex = new PlexClient('made-up-token', 'made-up-client', `http://${LOCAL}:${(server.address() as AddressInfo).port}`);
    assert.deepEqual(await plex.playerTimeline('P1'), playing);
    assert.deepEqual(asked, ['/player/timeline/poll?wait=0&commandID=N', '/player/timeline/subscribe?protocol=http&port=32400&commandID=N', '/player/timeline/poll?wait=0&commandID=N']);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
