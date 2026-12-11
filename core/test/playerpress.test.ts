import { test } from 'node:test';
import assert from 'node:assert/strict';
import { control, STALE_SEEK_MS } from '../src/tv/remote.ts';

// The mini player's presses during a stall (Nov 15): a burst of skips and seeks reached the TV all at once,
// minutes after they were pressed. A press is sent at once or dropped; it is never sent later.

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}

/** A Plex with one phone playing a film; `slow` holds back its answers about what plays. */
function fakePlex(id: string, slow?: Promise<void>) {
  const sent: string[] = [];
  const plex = {
    sent,
    players: async () => (await slow, [{ id, name: 'Phone', product: 'Plex for Android' }]),
    raw: async (p: string) => {
      await slow;
      if (p === '/status/sessions') return { MediaContainer: { Metadata: [{ ratingKey: '55', viewOffset: 600_000, duration: 7_200_000, Player: { machineIdentifier: id, state: 'playing' } }] } };
      return { MediaContainer: { Metadata: [{ type: 'movie', title: 'A Film', duration: 7_200_000 }] } };
    },
    playerCommand: async (_player: string, path: string) => void sent.push(path),
    setPartStreams: async () => {},
  };
  return plex;
}

test('a press Core could not send within its limit is dropped with "not sent", and is not sent later either', async () => {
  let answer!: () => void;
  const plex = fakePlex('press-1', new Promise<void>((r) => (answer = r)));
  const started = Date.now();
  await assert.rejects(control(plex as never, new MemState() as never, 'press-1', 'skip', -10, () => {}, { limitMs: 80 }), /^Error: not_sent$/);
  assert.ok(Date.now() - started < 1000);
  // Plex answers at last: the press was dropped, nothing reaches the TV.
  answer();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(plex.sent, []);
});

test('a press that can be sent in time is sent once, as before', async () => {
  const plex = fakePlex('press-2');
  assert.deepEqual(await control(plex as never, new MemState() as never, 'press-2', 'pause', undefined, () => {}, { age: 2_000 }), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plex.sent, ['/player/playback/pause?type=video']);
});

test('a seek or a skip from a panel whose position is older than fifteen seconds is refused and nothing is sent; other presses and a fresh panel go through', async () => {
  const plex = fakePlex('press-3');
  const state = new MemState();
  for (const [action, value] of [['seek', 0], ['skip', -10]] as const)
    await assert.rejects(control(plex as never, state as never, 'press-3', action, value, () => {}, { age: STALE_SEEK_MS + 1 }), /^Error: stale_position$/);
  assert.deepEqual(plex.sent, []);
  await control(plex as never, state as never, 'press-3', 'seek', 60_000, () => {}, { age: STALE_SEEK_MS - 1 });
  // A page from before this version sends no age: its seek is taken as before.
  await control(plex as never, state as never, 'press-3', 'seek', 120_000, () => {});
  // Stopping needs no position.
  await control(plex as never, state as never, 'press-3', 'stop', undefined, () => {}, { age: 60_000 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plex.sent, ['/player/playback/seekTo?offset=60000&type=video', '/player/playback/seekTo?offset=120000&type=video', '/player/playback/stop?type=video']);
});

/** The remote's module loaded afresh, with nothing remembered from the tests before. */
const freshRemote = (n: number) => `../src/tv/remote.ts?fresh=${n}`;

test("Core's limit for a quick press is shorter than the page's wait: \"not sent\" reaches the page before the page gives up", async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const num = (file: string, re: RegExp) => Number(re.exec(fs.readFileSync(path.join(import.meta.dirname, '..', '..', file), 'utf8'))?.[1].replace(/_/g, ''));
  const core = num('core/src/tv/remote.ts', /const PRESS_MS = ([\d_]+)/);
  const page = num('web/src/pollflight.ts', /PRESS_LIMIT_MS = ([\d_]+)/);
  assert.equal(core, 3000);
  assert.equal(page, 6000);
});

test('the limit covers everything up to the hand-over: a press whose last question before the command is slow is dropped too, and never reaches the TV', async () => {
  // (Its own copy of the module: what plays and the players are remembered for a few seconds between presses.)
  const { control } = (await import(freshRemote(4))) as typeof import('../src/tv/remote.ts');
  const plex = fakePlex('press-4');
  // What plays is known at once; the title's details (asked before the command is sent) come late.
  const raw = plex.raw;
  let slow = false;
  plex.raw = async (p: string) => {
    if (slow && p.startsWith('/library/metadata/')) await new Promise((r) => setTimeout(r, 300));
    return raw(p);
  };
  slow = true;
  await assert.rejects(control(plex as never, new MemState() as never, 'press-4', 'pause', undefined, () => {}, { limitMs: 100 }), /^Error: not_sent$/);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(plex.sent, [], 'the press reached the TV after it was answered "not sent"');
});

test('a press handed over in time is "sent": its answer is waited for even when what follows the hand-over is slow', async () => {
  const { control } = (await import(freshRemote(5))) as typeof import('../src/tv/remote.ts');
  const plex = fakePlex('press-5');
  // Warm: what plays and its tracks are known. Then the write that follows the command takes longer than the limit.
  const raw = plex.raw;
  plex.raw = async (p: string) => (p.startsWith('/library/metadata/') ? { MediaContainer: { Metadata: [{ type: 'movie', title: 'A Film', duration: 7_200_000, Media: [{ Part: [{ id: 5, Stream: [{ id: 2, streamType: 3, displayTitle: 'Hebrew' }] }] }] }] } } : raw(p));
  await control(plex as never, new MemState() as never, 'press-5', 'pause', undefined, () => {});
  plex.sent.length = 0;
  plex.setPartStreams = () => new Promise<void>((r) => setTimeout(r, 300));
  const started = Date.now();
  assert.deepEqual(await control(plex as never, new MemState() as never, 'press-5', 'subtitle', 2, () => {}, { limitMs: 100 }), { ok: true });
  assert.deepEqual(plex.sent, ['/player/playback/setStreams?subtitleStreamID=2&type=video']);
  assert.ok(Date.now() - started >= 250, 'the answer came before the work that followed the hand-over ended');
});

test('the route passes the age of the panel on: a jump from an old panel is refused before Plex is asked anything; without an age it goes on to Plex', async () => {
  const Fastify = (await import('fastify')).default;
  const { tvRoutes } = await import('../src/routes/tv.ts');
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (async () => {
    fetched++;
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const app = Fastify();
  await app.register(tvRoutes, { secrets: { get: () => ({ plexToken: 'made-up', plexClientId: 'test' }) } as never, state: new MemState() as never });
  try {
    const old = await app.inject({ method: 'POST', url: '/api/tvs/control', payload: { player: 'press-6', action: 'seek', value: 60_000, age: 60_000 } });
    assert.equal(old.statusCode, 502);
    assert.equal(old.json().error, 'stale_position');
    assert.equal(fetched, 0);
    const fresh = await app.inject({ method: 'POST', url: '/api/tvs/control', payload: { player: 'press-6', action: 'seek', value: 60_000, age: 2_000 } });
    assert.notEqual(fresh.json().error, 'stale_position');
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test('a stop Core could not send within its limit is dropped with "not sent" like any quick press, and does not reach the TV later', async () => {
  let answer!: () => void;
  const plex = fakePlex('press-stop', new Promise<void>((r) => (answer = r)));
  await assert.rejects(control(plex as never, new MemState() as never, 'press-stop', 'stop', null, () => {}, { limitMs: 80 }), /^Error: not_sent$/);
  // Plex answers at last: the stop was dropped. Sent now, it would end whatever plays there by then.
  answer();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(plex.sent, []);
});
