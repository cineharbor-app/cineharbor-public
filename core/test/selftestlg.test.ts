// The self-test's way "Plex on the LG" end to end: Watch on TV's own play (`playOnTv`), the mini player's commands
// (`control`), the TV's Plex app's own timeline, and the LG itself (its power and app read, its mute, put back) on a
// stand-in LG TV on a loopback address of this run's own. Plex and the TV's Plex app are a fake with only the methods
// used: a player that plays from where it is told, 100 seconds of film for each real second. Made-up names only.
import './nodocker.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { WebSocketServer } from 'ws';
import { playOnTv } from '../src/tv/play.ts';
import { stopRelay } from '../src/tv/relay.ts';
import { control } from '../src/tv/remote.ts';
import { lgLook, lgMuted, lgPutBack, lgSetMute } from '../src/tv/lgpath.ts';
import { SelfTest, wayWorked, type PlexMark } from '../src/tv/selftest.ts';
import { selfTestDriver, selfTestScreens, sessionLines, type WaysDeps } from '../src/tv/selftestways.ts';

const net = `127.${1 + ((process.pid >> 8) % 254)}.${process.pid & 255}`;
const TV = `${net}.21`;
const tvSaid: { uri: string; payload: unknown }[] = [];
const lg = { muted: false, power: 'Active', app: 'com.webos.app.hdmi2' };
let server: WebSocketServer;
before(() => {
  // Every UDP send (Wake-on-LAN, "who is there?") is swallowed: nothing leaves this machine.
  (dgram.Socket.prototype as unknown as { send: (...a: unknown[]) => void }).send = function (...a: unknown[]) {
    const cb = a.find((x) => typeof x === 'function') as ((e: null) => void) | undefined;
    if (cb) setImmediate(() => cb(null));
  };
  server = new WebSocketServer({ host: TV, port: 3000 });
  server.on('connection', (ws) => {
    ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'register') return ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'made-up-key' } }));
      tvSaid.push({ uri: m.uri, payload: m.payload });
      const answer = (payload: unknown) => ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, ...(payload as object) } }));
      if (m.uri === 'ssap://com.webos.service.tvpower/power/getPowerState') return answer({ state: lg.power });
      if (m.uri === 'ssap://com.webos.applicationManager/getForegroundAppInfo') return answer({ appId: lg.app });
      if (m.uri === 'ssap://audio/getVolume') return answer({ volumeStatus: { volume: 11, muteStatus: lg.muted } });
      if (m.uri === 'ssap://audio/setMute') lg.muted = !!m.payload?.mute;
      if (m.uri === 'ssap://system.launcher/launch') lg.app = String(m.payload?.id);
      answer({});
    });
  });
});
after(() => server.close());

const KEY = '31337';
/** The TV's Plex app as Plex relays it: a player that plays from where it is told. */
class FakePlexApp {
  state: 'playing' | 'paused' | 'stopped' = 'stopped';
  base = 0;
  t = Date.now();
  key: string | null = null;
  commands: string[] = [];
  mark: PlexMark = { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 };
  pos() {
    return this.state === 'playing' ? this.base + (Date.now() - this.t) * 100 : this.base;
  }
  set(state: FakePlexApp['state'], base = this.pos()) {
    this.base = base;
    this.t = Date.now();
    this.state = state;
  }
  plex() {
    const P1 = { id: 'P1', name: 'LG OLED55C45LA.AAA', product: 'Plex for LG', address: '192.0.2.5' };
    const session = () => (this.state === 'stopped' || !this.key ? [] : [{ type: 'movie', ratingKey: this.key, viewOffset: Math.round(this.pos()), Player: { machineIdentifier: 'P1', product: 'Plex for LG', address: '192.0.2.5', state: this.state } }]);
    return {
      players: async () => [P1],
      preferSubtitles: async () => null,
      resumeOffset: async () => this.mark.viewOffsetMs,
      machineId: async () => 'abcdef0123456789',
      playOn: async (_id: string, key: string, _server: unknown, _ms: number, offset: number) => {
        this.key = key;
        this.set('playing', offset);
      },
      playerTimeline: async () => (this.state === 'stopped' || !this.key ? null : { state: this.state, time: Math.round(this.pos()), duration: this.mark.durationMs, ratingKey: this.key }),
      playerCommand: async (_id: string, path: string) => {
        this.commands.push(path.split('?')[0]);
        if (path.startsWith('/player/playback/pause')) this.set('paused');
        else if (path.startsWith('/player/playback/play')) this.set('playing');
        else if (path.startsWith('/player/playback/seekTo')) this.set(this.state, Number(new URLSearchParams(path.split('?')[1]).get('offset')));
        else if (path.startsWith('/player/playback/stop')) {
          // The TV's app tells Plex where it stopped (far from the end: not watched).
          this.mark.viewOffsetMs = Math.round(this.pos());
          this.set('stopped');
        }
      },
      reportTimeline: async () => {},
      raw: async (p: string) => {
        if (p === '/status/sessions') return { MediaContainer: { Metadata: session() } };
        if (p.startsWith('/library/metadata/')) return { MediaContainer: { Metadata: [{ type: 'movie', title: 'A Made-up Film', ratingKey: KEY, duration: this.mark.durationMs }] } };
        return { MediaContainer: {} };
      },
    };
  }
}

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
async function until(what: () => boolean, ms = 30_000) {
  for (const t0 = Date.now(); !what(); ) {
    if (Date.now() - t0 > ms) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('Plex on the LG end to end: the TV read, its sound off, Watch on TV from a place far from the end, playing, paused, played again, a minute forward, stopped by the mini player\'s commands; Plex kept the place, the sound and the input back', async () => {
  const app = new FakePlexApp();
  const plex = app.plex();
  const state = store();
  state.set('tvs', [{ id: 'tv-living', ip: TV, name: 'Living room', model: 'OLED55C45LA', clientKey: 'made-up-key', playerId: 'P1', macs: ['aa:bb:cc:00:11:22'] }]);
  const log: string[] = [];
  const ways: WaysDeps = {
    tvs: () => state.get('tvs') ?? [],
    paths: () => ({}),
    castTvs: () => [],
    cast: () => null,
    airplay: () => null,
    pairing: () => null,
    sessions: async () => sessionLines(await plex.raw('/status/sessions')),
    serverId: async () => 'abcdef0123456789',
    lg: {
      look: lgLook,
      muted: lgMuted,
      setMute: lgSetMute,
      putBack: lgPutBack,
      play: (id, key, signal) => playOnTv(state as never, plex as never, `lg:${id}`, key, 'abcdef0123456789', (m) => log.push(m), { signal }),
      control: (pid, a, v) => control(plex as never, state as never, pid, a, v, (m) => log.push(m), { limitMs: 8000 }),
      timeline: () => plex.playerTimeline(),
    },
  };
  const t = new SelfTest({
    state,
    screens: () => selfTestScreens(ways),
    driver: (x) => selfTestDriver(ways, x),
    plex: {
      mark: async () => ({ ...app.mark }),
      sessions: ways.sessions,
      setOffset: async (_k, ms) => ((app.mark.viewOffsetMs = ms), true),
      unwatched: async () => (Object.assign(app.mark, { viewOffsetMs: 0, viewCount: 0 }), true),
      films: async () => [{ key: KEY, title: 'A Made-up Film', minutes: 30, fresh: true }],
    },
    watching: () => false,
  });
  Object.assign(t.limits, { advanceMs: 100, pollMs: 10, controlMs: 4000, plexMs: 4000, stopMs: 4000, startMs: 15_000, wayMs: 60_000, prepareMs: 4000, restoreMs: 4000, lateMs: 300, lateEveryMs: 20 });
  assert.deepEqual(selfTestScreens(ways).map((s) => s.ways.map((w) => w.way)), [['lg_plex']]);
  assert.equal((await t.start('lg-tv-living')).ok, true);
  await until(() => !t.isRunning());
  stopRelay('P1');
  const w = t.last()!.results[0];
  assert.ok(wayWorked(w), JSON.stringify(w.steps));
  assert.deepEqual(w.steps.find((s) => s.step === 'screen'), { step: 'screen', verdict: 'ok', why: 'was_on' });
  for (const c of ['/player/playback/pause', '/player/playback/play', '/player/playback/seekTo', '/player/playback/stop']) assert.ok(app.commands.includes(c), `${c}: ${app.commands.join(', ')}`);
  assert.equal(lg.muted, false, "the TV's sound back");
  assert.ok(tvSaid.some((x) => x.uri === 'ssap://audio/setMute' && (x.payload as { mute?: boolean }).mute === true), 'it was muted for the test');
  assert.deepEqual(tvSaid.filter((x) => x.uri === 'ssap://system.launcher/launch').at(-1)?.payload, { id: 'com.webos.app.hdmi2' }, 'the app (input) that was in front, back');
  assert.ok(!tvSaid.some((x) => x.uri === 'ssap://system/turnOff'), 'a TV that was on is never turned off');
  assert.deepEqual(app.mark, { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 }, "Plex's place of the film put back");
  assert.equal(state.get('watch.log'), null, 'not in Recently watched');
});
