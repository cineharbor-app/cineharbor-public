import { test } from 'node:test';
import assert from 'node:assert/strict';
import { magicPacket, parseGdm, parseSsdp } from '../src/tv/lg.ts';
import { linkPlayer, matchPlayer, renameTv, tvViews, type TvRecord } from '../src/tv/tvs.ts';

class MemState {
  m = new Map<string, unknown>();
  get<T>(k: string) {
    return (this.m.get(k) as T) ?? null;
  }
  set(k: string, v: unknown) {
    this.m.set(k, v);
  }
}

test('SSDP reply and Wake-on-LAN packet', () => {
  const r = parseSsdp('HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.30:1775/\r\nST: urn:lge-com:service:webos-second-screen:1\r\nUSN: uuid:abc::urn:lge-com:service:webos-second-screen:1\r\n\r\n');
  assert.equal(r.location, 'http://192.168.1.30:1775/');
  assert.equal(r.usn, 'uuid:abc::urn:lge-com:service:webos-second-screen:1');
  const p = magicPacket('a8:23:fe:01:02:03');
  assert.equal(p.length, 102);
  assert.deepEqual([...p.subarray(0, 6)], [255, 255, 255, 255, 255, 255]);
  assert.deepEqual([...p.subarray(96)], [0xa8, 0x23, 0xfe, 1, 2, 3]);
});

test('an open Plex player is linked to its LG TV by model; others listed by their own name', () => {
  const state = new MemState();
  state.set('tvs', [{ id: 'uuid:office', ip: '192.168.1.30', friendlyName: "Office TV", model: 'OLED55C45LA', clientKey: 'k', macs: ['a8:23:fe:01:02:03'] }] satisfies TvRecord[]);
  const players = [
    { id: 'p1', name: 'LG OLED55C45LA.AAAAAA', product: 'Plex for LG' },
    { id: 'p2', name: 'iPhone', product: 'Plex for iOS' },
  ];
  const v = tvViews(state as never, players);
  assert.deepEqual(v.map((x) => [x.id, x.name, x.open, x.paired]), [
    ['lg:uuid:office', "Office TV", true, true],
    ['plex:p2', 'iPhone', true, false],
  ]);
  assert.equal((state.get<TvRecord[]>('tvs') ?? [])[0].playerId, 'p1');
  renameTv(state as never, 'lg:uuid:office', 'משרד');
  renameTv(state as never, 'plex:p2', 'הטלפון');
  assert.deepEqual(tvViews(state as never, players).map((x) => x.name), ['משרד', 'הטלפון']);
});

test('two TVs of the same model: no guessing by model', () => {
  const tv = { id: 'a', ip: '1', model: 'OLED55C45LA' };
  const players = [
    { id: 'p1', name: 'LG OLED55C45LA.AAA', product: 'Plex for LG' },
    { id: 'p2', name: 'LG OLED55C45LA.BBB', product: 'Plex for LG' },
  ];
  assert.equal(matchPlayer(tv, players), null);
  assert.equal(matchPlayer({ ...tv, playerId: 'p2' }, players)!.id, 'p2');
});

import { parseHardwarePorts, relayProgress, stopRelay } from '../src/tv/tvs.ts';
import { parsePlayerTimeline } from '../src/plex/plex.ts';

test('player timeline: JSON and XML answers; stopped means nothing', () => {
  assert.deepEqual(parsePlayerTimeline({ MediaContainer: { Timeline: [{ type: 'music', state: 'stopped' }, { type: 'video', state: 'playing', time: 120000, duration: 2400000, ratingKey: '27618' }] } }), { state: 'playing', time: 120000, duration: 2400000, ratingKey: '27618' });
  assert.deepEqual(parsePlayerTimeline('<MediaContainer><Timeline type="video" state="paused" time="5000" duration="9000" ratingKey="7" /></MediaContainer>'), { state: 'paused', time: 5000, duration: 9000, ratingKey: '7' });
  assert.equal(parsePlayerTimeline('<MediaContainer><Timeline type="video" state="stopped" /></MediaContainer>'), null);
});

test('networksetup: Ethernet port and its device', () => {
  const out = 'Hardware Port: Ethernet\nDevice: en0\nEthernet Address: aa\n\nHardware Port: Wi-Fi\nDevice: en1\nEthernet Address: bb\n';
  assert.deepEqual(parseHardwarePorts(out), [{ port: 'Ethernet', device: 'en0' }, { port: 'Wi-Fi', device: 'en1' }]);
});

test('progress relay: reports the TV position to Plex, then "stopped" when it ends', async () => {
  const reports: string[] = [];
  const answers: (object | null)[] = [{ state: 'playing', time: 61000, duration: 9000000, ratingKey: '5' }, { state: 'playing', time: 81000, duration: 9000000, ratingKey: '5' }, null, null];
  const plex = {
    playerTimeline: async () => (answers.length ? answers.shift() : null),
    reportTimeline: async (k: string, s: string, t: number) => void reports.push(`${k}:${s}:${t}`),
  };
  relayProgress(plex as never, 'tv1', 'Bedroom TV', () => {}, 5);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(reports, ['5:playing:61000', '5:playing:81000', '5:stopped:81000']);
});

test('progress relay: no jump on one reading (it must really play first), nothing reported while getting there; a restart at 0 never overwrites', async () => {
  const reports: string[] = [];
  const commands: string[] = [];
  // One reading at 0:02 (not yet seen moving): no jump yet, and no position reported to Plex.
  const answers: (object | null)[] = [{ state: 'playing', time: 2000, duration: 9000000, ratingKey: '5' }];
  const plex = {
    playerTimeline: async () => (answers.length ? answers.shift() : null),
    reportTimeline: async (k: string, s: string, t: number) => void reports.push(`${k}:${s}:${t}`),
    playerCommand: async (_p: string, path: string) => void commands.push(path),
  };
  relayProgress(plex as never, 'tv2', 'Bedroom TV', () => {}, 5, { ratingKey: '5', offset: 300000 });
  await new Promise((r) => setTimeout(r, 900));
  assert.deepEqual(commands, []);
  assert.deepEqual(reports, []);
  stopRelay('tv2');

  const r2: string[] = [];
  const a2: (object | null)[] = [{ state: 'playing', time: 3000, duration: 9000000, ratingKey: '6' }, null, null];
  relayProgress({ playerTimeline: async () => (a2.length ? a2.shift() : null), reportTimeline: async (k: string, s: string, t: number) => void r2.push(`${k}:${s}:${t}`) } as never, 'tv3', 'Bedroom TV', () => {}, 5);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(r2, []);
});

import { playingNow } from '../src/tv/tvs.ts';
test('playingNow: a TV that did not answer but plays the item counts as started', async () => {
  const seq = [null, { state: 'buffering', time: 0, duration: 1, ratingKey: '9' }];
  const plex = { playerTimeline: async () => seq.shift() ?? null };
  assert.equal(await playingNow(plex as never, 'tv', '9', 3, 1), true);
  assert.equal(await playingNow({ playerTimeline: async () => ({ state: 'playing', time: 0, duration: 1, ratingKey: '8' }) } as never, 'tv', '9', 2, 1), false);
});

test('two TVs of the same model: the player name cannot link them, and a player belongs to one TV only', () => {
  const bedroom: TvRecord = { id: 'b', ip: '192.168.1.20', model: 'OLED65', clientKey: 'x' };
  const living: TvRecord = { id: 'l', ip: '192.168.1.21', model: 'OLED65', clientKey: 'y' };
  const players = [{ id: 'p1', name: 'LG OLED65', product: 'Plex for LG' }];
  // Only the bedroom TV is on: its player must not be linked to the living room TV just because the name matches.
  assert.equal(matchPlayer(living, players, new Set(), [bedroom, living]), null);
  // A wrong old link (the living room TV has the bedroom TV's player) does not take it from the TV that has it.
  const st = new MemState();
  st.set('tvs', [{ ...bedroom, playerId: 'p1' }, { ...living, playerId: 'p1' }]);
  linkPlayer(st as never, 'b', 'p1');
  const list = st.get<TvRecord[]>('tvs')!;
  assert.equal(list.find((t) => t.id === 'b')!.playerId, 'p1');
  assert.equal(list.find((t) => t.id === 'l')!.playerId, undefined);
});

test('a Plex player answering "who is there?" gives its id (its address comes with the answer)', () => {
  const r = parseGdm('HTTP/1.0 200 OK\r\nContent-Type: plex/media-player\r\nResource-Identifier: abc123\r\nName: LG OLED65\r\nPort: 36866\r\nProduct: Plex for LG\r\n\r\n');
  assert.deepEqual(r, { id: 'abc123', name: 'LG OLED65', product: 'Plex for LG' });
  assert.equal(parseGdm('HTTP/1.0 200 OK\r\n\r\n'), null);
});

test('an episode played to the end starts the next one; not when the viewer stopped it', async () => {
  const runCase = async (stopByViewer: boolean) => {
    const played: string[] = [];
    const D = 2_700_000;
    const seq: (object | null)[] = [
      // Played to its very end (the readings come every few ms here).
      { state: 'playing', time: D - 30_000, duration: D, ratingKey: '11' },
      { state: 'playing', time: D - 3_000, duration: D, ratingKey: '11' },
      null,
      null,
    ];
    const plex = {
      playerTimeline: async () => (seq.length ? seq.shift() : null),
      reportTimeline: async () => {},
      playerCommand: async () => {},
      raw: async (p: string) =>
        p.endsWith('/allLeaves')
          ? { MediaContainer: { Metadata: [{ ratingKey: 11, parentIndex: 1, index: 1 }, { ratingKey: 12, parentIndex: 1, index: 2 }] } }
          : { MediaContainer: { Metadata: [{ type: 'episode', grandparentRatingKey: 10 }] } },
      machineId: async () => 'srv',
      preferSubtitles: async () => null,
      resumeOffset: async () => 0,
      players: async () => [{ id: 'pl', name: 'TV', product: 'Plex for LG', address: '192.168.1.10' }],
      playOn: async (_p: string, key: string) => void played.push(key),
    };
    const st = new MemState();
    relayProgress(plex as never, 'pl', 'TV', () => {}, 5, undefined, { state: st as never, viewId: 'plex:pl' });
    if (stopByViewer) (await import('../src/tv/tvs.ts')).stoppedByViewer('pl');
    await new Promise((r) => setTimeout(r, 400));
    stopRelay('pl');
    return played;
  };
  assert.deepEqual(await runCase(false), ['12']);
  assert.deepEqual(await runCase(true), []);
});

test("the controls' stop (the one stop and remove uses too) marks the viewing as stopped by the viewer: an episode that then reads as ended does not start the next one", async () => {
  const { control } = await import('../src/tv/remote.ts');
  const played: string[] = [];
  const D = 2_700_000;
  let stopped = false;
  const plex = {
    // Near its very end; once the stop went out the TV says nothing plays.
    playerTimeline: async () => (stopped ? null : { state: 'playing', time: D - 3_000, duration: D, ratingKey: '21' }),
    reportTimeline: async () => {},
    playerCommand: async (_p: string, path: string) => void (path.includes('/stop') && (stopped = true)),
    raw: async (p: string) =>
      p === '/status/sessions'
        ? { MediaContainer: { Metadata: [] } }
        : p.endsWith('/allLeaves')
          ? { MediaContainer: { Metadata: [{ ratingKey: 21, parentIndex: 1, index: 1 }, { ratingKey: 22, parentIndex: 1, index: 2 }] } }
          : { MediaContainer: { Metadata: [{ type: 'episode', grandparentRatingKey: 20, duration: D }] } },
    machineId: async () => 'srv',
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [{ id: 'box-stop', name: 'Box', product: 'Plex HTPC', address: '192.168.1.11' }],
    playOn: async (_p: string, key: string) => void played.push(key),
  };
  const st = new MemState();
  relayProgress(plex as never, 'box-stop', 'Box', () => {}, 5, undefined, { state: st as never, viewId: 'plex:box-stop' });
  for (let i = 0; i < 100 && !relaysNow().some((r) => r.playerId === 'box-stop' && r.ratingKey === '21'); i++) await new Promise((r) => setTimeout(r, 5));
  await control(plex as never, st as never, 'box-stop', 'stop', null);
  assert.equal(stopped, true, 'the stop did not reach the player');
  await new Promise((r) => setTimeout(r, 400));
  stopRelay('box-stop');
  assert.deepEqual(played, []);
});

test('one player linked to two TVs (an old mix-up): forgotten on both, so neither claims it wrongly', () => {
  const st = new MemState();
  st.set('tvs', [
    { id: 'b', ip: '192.168.1.20', model: 'OLED65', clientKey: 'x', playerId: 'p1' },
    { id: 'l', ip: '192.168.1.21', model: 'OLED65', clientKey: 'y', playerId: 'p1' },
  ] satisfies TvRecord[]);
  const views = tvViews(st as never, [{ id: 'p1', name: 'LG OLED65', product: 'Plex for LG' }]);
  assert.ok(views.filter((v) => v.kind === 'lg').every((v) => !v.open));
  assert.ok(st.get<TvRecord[]>('tvs')!.every((t) => !t.playerId));
});

test('which TV a player is: the address it streams from in Plex decides, even for same-model TVs', async () => {
  const { resolvePlayerTv } = await import('../src/tv/identify.ts');
  const st = new MemState();
  st.set('tvs', [
    { id: 'b', ip: '192.168.1.20', model: 'OLED65', playerId: 'p1' },
    { id: 'l', ip: '192.168.1.21', model: 'OLED65', playerId: 'p1' },
  ] satisfies TvRecord[]);
  const plex = { raw: async () => ({ MediaContainer: { Metadata: [{ Player: { machineIdentifier: 'p1', address: '192.168.1.20' } }] } }) };
  const tv = await resolvePlayerTv(st as never, 'p1', true, false, plex as never);
  assert.equal(tv?.id, 'b');
  const list = st.get<TvRecord[]>('tvs')!;
  assert.equal(list.find((t) => t.id === 'b')!.playerId, 'p1');
  assert.equal(list.find((t) => t.id === 'l')!.playerId, undefined);
});

test('a relay replaced while it is still asking the TV sends nothing more, not even with the answer it gets back', async () => {
  const commands: { at: number; path: string }[] = [];
  let calls = 0;
  let t1 = 0;
  let release!: () => void;
  let asked!: () => void;
  const secondAsked = new Promise<void>((r) => (asked = r));
  const plex = {
    playerTimeline: async () => {
      calls++;
      if (calls === 1) {
        t1 = Date.now();
        return { state: 'playing', time: 1000, duration: 5_000_000, ratingKey: 'A' };
      }
      if (calls === 2) {
        asked();
        await new Promise<void>((r) => (release = r)); // the LG app answers slowly
        return { state: 'playing', time: 1000 + (Date.now() - t1), duration: 5_000_000, ratingKey: 'A' };
      }
      return null;
    },
    playerCommand: async (_id: string, path: string) => void commands.push({ at: Date.now(), path }),
    reportTimeline: async () => {},
  };
  // Film A saved at 50 min: the relay is bringing it there (asks every second).
  relayProgress(plex as never, 'rp', 'TV', () => {}, 5000, { ratingKey: 'A', offset: 3_000_000 });
  await secondAsked;
  // Title B is played on the same TV while that question is out.
  const replacedAt = Date.now();
  const mine = relayProgress(plex as never, 'rp', 'TV', () => {}, 5000, { ratingKey: 'B', offset: 0 });
  await new Promise((r) => setTimeout(r, 300));
  release(); // the old question comes back with A still moving on from 0: "pause + jump to 50 min" would be next
  await new Promise((r) => setTimeout(r, 300));
  stopRelay('rp', mine);
  assert.deepEqual(commands.filter((c) => c.at >= replacedAt).map((c) => c.path), []);
});

test('two quick taps for different titles on one TV: the last tap is what plays, the first is never sent after it', async () => {
  const { playOnTv } = await import('../src/tv/tvs.ts');
  const st = new MemState();
  st.set('tvs', []);
  const P = { id: 'tap', name: 'LG OLED55C45LA.PPP', product: 'Plex for LG', address: '192.168.0.10' };
  const sent: string[] = [];
  let release!: () => void;
  let asked!: () => void;
  const firstAsked = new Promise<void>((r) => (asked = r));
  let polls = 0;
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, key: string) => void sent.push(key),
    playerTimeline: async () => {
      if (++polls === 1) {
        // The first tap's "already playing it?" question: the TV is slow to answer this one.
        asked();
        await new Promise<void>((r) => (release = r));
      }
      return null;
    },
    playerCommand: async () => {},
    reportTimeline: async () => {},
  };
  const x = playOnTv(st as never, plex as never, 'plex:tap', 'X', 'srv').catch((e: Error) => e.message);
  await firstAsked;
  await playOnTv(st as never, plex as never, 'plex:tap', 'Y', 'srv');
  release();
  assert.equal(await x, 'superseded');
  stopRelay('tap');
  assert.deepEqual(sent, ['Y']);
});

test("a stop with the TV's own remote in the credits does not start the next episode", async () => {
  const runCase = async (left: number) => {
    const played: string[] = [];
    const D = 2_600_000;
    let reads = 0;
    const plex = {
      // Playing with `left` ms to go, then the TV says nothing is playing (asked every 100 ms here).
      playerTimeline: async () => (++reads <= 2 ? { state: 'playing', time: D - left + reads * 100, duration: D, ratingKey: 'E' } : null),
      reportTimeline: async () => {},
      playerCommand: async () => {},
      raw: async (p: string) =>
        p.endsWith('/allLeaves')
          ? { MediaContainer: { Metadata: [{ ratingKey: 'E', parentIndex: 1, index: 1 }, { ratingKey: 'E2', parentIndex: 1, index: 2 }] } }
          : { MediaContainer: { Metadata: [{ type: 'episode', grandparentRatingKey: 'S' }] } },
      machineId: async () => 'srv',
      preferSubtitles: async () => null,
      resumeOffset: async () => 0,
      players: async () => [{ id: 'cr', name: 'TV', product: 'Plex for LG', address: '192.168.1.10' }],
      playOn: async (_p: string, key: string) => void played.push(key),
    };
    const st = new MemState();
    relayProgress(plex as never, 'cr', 'TV', () => {}, 100, undefined, { state: st as never, viewId: 'plex:cr' });
    await new Promise((r) => setTimeout(r, 1500));
    stopRelay('cr');
    return played;
  };
  // Stopped with 2 minutes of credits to go: the viewer's stop, not the end.
  assert.deepEqual(await runCase(120_000), []);
  // Three seconds to go and then nothing playing: it reached the end.
  assert.deepEqual(await runCase(3_000), ['E2']);
});

test('"next episode by itself: off" still holds when the TV is followed again after a Core restart', async () => {
  const { setAutoNext, autoNextOn } = await import('../src/tv/tvs.ts');
  const D = 2_600_000;
  const st = new MemState();
  const played: string[] = [];
  let reads = 0;
  let ending = false;
  const plex = {
    // Mid-episode at first; after the restart it plays to its very end and stops by itself.
    playerTimeline: async () => (!ending ? { state: 'playing', time: 600_000, duration: D, ratingKey: 'E' } : ++reads <= 2 ? { state: 'playing', time: D - 3_000, duration: D, ratingKey: 'E' } : null),
    reportTimeline: async () => {},
    playerCommand: async () => {},
    raw: async (p: string) =>
      p.endsWith('/allLeaves')
        ? { MediaContainer: { Metadata: [{ ratingKey: 'E', parentIndex: 1, index: 1 }, { ratingKey: 'E2', parentIndex: 1, index: 2 }] } }
        : { MediaContainer: { Metadata: [{ type: 'episode', grandparentRatingKey: 'S' }] } },
    machineId: async () => 'srv',
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [{ id: 'nn', name: 'TV', product: 'Plex for LG', address: '192.168.1.10' }],
    playOn: async (_p: string, key: string) => void played.push(key),
  };
  // Episode E plays (followed with auto-next); the owner switches auto-next off in the mini player.
  relayProgress(plex as never, 'nn', 'TV', () => {}, 5_000, { ratingKey: 'E', offset: 0 }, { state: st as never, viewId: 'plex:nn' });
  setAutoNext('nn', false);
  // Core restarts: what was only in memory is gone.
  stopRelay('nn');
  assert.equal(autoNextOn('nn', st as never, 'E'), false);
  assert.equal(autoNextOn('nn', st as never, 'E2'), true);
  // The watcher follows the TV again; the episode reaches its end.
  ending = true;
  relayProgress(plex as never, 'nn', 'TV', () => {}, 5, undefined, { state: st as never, viewId: 'plex:nn' });
  await new Promise((r) => setTimeout(r, 400));
  stopRelay('nn');
  assert.deepEqual(played, []);
});

test('a Core restart while a film is being brought to its saved place carries the jump on, and never saves the early place over it', async () => {
  const { startTvWatcher } = await import('../src/tv/tvs.ts');
  const st = new MemState();
  const target = 3_000_000; // saved at 50 min
  let startedAt = Date.now();
  const reports: { ratingKey: string; time: number }[] = [];
  const seeks: number[] = [];
  let sawSeek!: () => void;
  const firstSeek = new Promise<void>((r) => (sawSeek = r));
  const plex = {
    // The LG app plays from 0 whatever it is told, and here never takes the jump.
    playerTimeline: async () => ({ state: 'playing', time: Date.now() - startedAt, duration: 7_000_000, ratingKey: 'A' }),
    reportTimeline: async (ratingKey: string, _s: string, time: number) => void reports.push({ ratingKey, time }),
    playerCommand: async (_id: string, path: string) => {
      if (/seekTo/.test(path)) (seeks.push(Date.now()), sawSeek());
    },
    players: async () => [{ id: 'rs', name: 'LG OLED55C45LA.PPP', product: 'Plex for LG', address: '192.168.0.10' }],
    raw: async () => ({ MediaContainer: { Metadata: [] } }),
    machineId: async () => 'srv',
  };
  relayProgress(plex as never, 'rs', 'TV', () => {}, 5_000, { ratingKey: 'A', offset: target }, { state: st as never, viewId: 'plex:rs' });
  await firstSeek;
  // Core restarts right after the jump was sent: what was only in memory is gone. Back about a minute
  // later, the TV plays on from 1:05.
  stopRelay('rs');
  startedAt = Date.now() - 65_000;
  const back = Date.now();
  const stop = startTvWatcher(() => plex as never, st as never, () => {}, 50);
  // Long enough for a plain follow's first report (after 5 s).
  await new Promise((r) => setTimeout(r, 6_500));
  stop();
  stopRelay('rs');
  assert.deepEqual(reports.filter((r) => r.time < target - 60_000), []);
  assert.ok(seeks.some((t) => t >= back), 'the jump to 50 min was not carried on');
});

test('a jump to a saved place recorded long ago is not carried on: the TV is just followed', async () => {
  const { startTvWatcher } = await import('../src/tv/tvs.ts');
  const st = new MemState();
  st.set('tv.pendingResume', { old: { ratingKey: 'A', target: 3_000_000, at: Date.now() - 11 * 60_000 } });
  const commands: string[] = [];
  const plex = {
    playerTimeline: async () => ({ state: 'playing', time: 65_000, duration: 7_000_000, ratingKey: 'A' }),
    reportTimeline: async () => {},
    playerCommand: async (_id: string, path: string) => void commands.push(path),
    players: async () => [{ id: 'old', name: 'LG OLED55C45LA.PPP', product: 'Plex for LG', address: '192.168.0.10' }],
    raw: async () => ({ MediaContainer: { Metadata: [] } }),
    machineId: async () => 'srv',
  };
  const stop = startTvWatcher(() => plex as never, st as never, () => {}, 50);
  await new Promise((r) => setTimeout(r, 3_000));
  stop();
  stopRelay('old');
  assert.deepEqual(commands, []);
});

test('a saved-state error inside the TV follower is logged and never stops Core', async () => {
  const { isFollowing } = await import('../src/tv/relay.ts');
  // The disk is full: every read of the saved state throws. The episode reaches its end, so the follower
  // asks the saved state whether "next episode by itself" is off.
  const state = {
    get: () => {
      throw new Error('SQLITE_FULL');
    },
    set: () => {},
  };
  const answers: (object | null)[] = [{ state: 'playing', time: 2_999_000, duration: 3_000_000, ratingKey: '7' }, null, null];
  const plex = {
    playerTimeline: async () => (answers.length ? answers.shift() : null),
    reportTimeline: async () => {},
    playerCommand: async () => {},
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const logs: string[] = [];
  try {
    relayProgress(plex as never, 'tvfull', 'Bedroom TV', (m) => logs.push(m), 5, undefined, { state: state as never, viewId: 'lg:x' });
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    stopRelay('tvfull');
  }
  assert.deepEqual(unhandled, []);
  assert.ok(logs.some((l) => /following Bedroom TV stopped: SQLITE_FULL/.test(l)), logs.join('\n'));
  assert.equal(isFollowing('tvfull'), false);
});

import { relaysNow, userControlled } from '../src/tv/tvs.ts';
test('the relay list for viewing mode adds no state, counts a TV just played with no reading yet as playing, a TV followed again with none as pending, and says playing for a TV still being brought to its saved place', async () => {
  // A TV that never answers its timeline: the relay exists from the play on, before Plex lists the TV.
  const silent = { playerTimeline: () => new Promise(() => {}), reportTimeline: async () => {}, playerCommand: async () => {} };
  relayProgress(silent as never, 'vm-new', 'TV', () => {}, 5, { ratingKey: '5', offset: 0 });
  relayProgress(silent as never, 'vm-jump', 'TV', () => {}, 5, { ratingKey: '5', offset: 300000 });
  relayProgress(silent as never, 'vm-paused', 'TV', () => {}, 5);
  // Followed again by the watcher (no play, no jump), not looked at yet: it may be paused.
  relayProgress(silent as never, 'vm-follow', 'TV', () => {}, 5);
  const paused = { state: 'paused', time: 90000, duration: 9000000, ratingKey: '5', at: Date.now() };
  // The TV paused for the jump to the saved place (we paused it), and a TV the viewer paused.
  userControlled('vm-jump', 'pause', paused);
  userControlled('vm-paused', 'pause', paused);
  const mine = () => relaysNow().filter((r) => r.playerId.startsWith('vm-')).sort((a, b) => a.playerId.localeCompare(b.playerId));
  try {
    assert.deepEqual(mine(), [
      { playerId: 'vm-follow', paused: false, pending: true },
      { playerId: 'vm-jump', paused: false, pending: false },
      { playerId: 'vm-new', paused: false, pending: false },
      { playerId: 'vm-paused', paused: true, pending: false, ratingKey: '5', time: 90000 },
    ]);
    // Reading it twice changes nothing; what it hands out is only the id, the flags and the last position
    // (none while it is being brought to its saved place: that position is ours, not the viewer's).
    assert.deepEqual(mine(), mine());
  } finally {
    // (Stopped even when a check fails, so no relay is left for the next tests.)
    for (const id of ['vm-new', 'vm-jump', 'vm-paused', 'vm-follow']) stopRelay(id);
  }
  assert.deepEqual(mine(), []);
});

import { readViewing, decide, NO_VIEWING, type ViewingState, type Frozen } from '../src/system/viewing.ts';
import { isFollowing } from '../src/tv/relay.ts';
test('a followed TV whose position has not moved for five minutes counts as paused, and viewing mode ends', async () => {
  // The TV's app is stuck, saying "buffering" at the same place for ever (say, its disk dropped off).
  const stuck = { state: 'buffering', time: 42 * 60_000, duration: 100 * 60_000, ratingKey: '9' };
  let looks = 0;
  const plex = {
    playerTimeline: async () => (looks++, { ...stuck }),
    reportTimeline: async () => {},
    playerCommand: async () => {},
    raw: async () => ({ MediaContainer: { size: 0 } }),
  };
  relayProgress(plex as never, 'vm-stuck', 'TV', () => {}, 5);
  try {
    while (looks < 2) await new Promise((r) => setTimeout(r, 1));
    const t0 = Date.now();
    let s: ViewingState = NO_VIEWING;
    let frozen: Frozen = {};
    const seen: string[] = [];
    let offAt: number | null = null;
    for (let t = t0; t <= t0 + 60 * 60_000; t += 30_000) {
      const r = await readViewing({ get: () => null, plex: plex as never, relays: relaysNow, frozen, now: t });
      frozen = r.frozen;
      seen.push(r.seen);
      const was = s.on;
      s = decide(s, r, { enabled: true }, 3600, t);
      if (was && !s.on && offAt === null) offAt = t;
    }
    assert.equal(seen[0], 'playing');
    assert.equal(seen[9], 'playing');
    assert.equal(seen[10], 'paused'); // five minutes on
    assert.deepEqual(frozen, { 'cineharbor-tv-vm-stuck:9': { offset: 42 * 60_000, since: t0 } });
    // Like a stuck session Plex lists itself: thirty minutes from the last playing reading (4.5 min), then two.
    assert.equal(offAt, t0 + 36 * 60_000);
    // It moves again: playing, watched afresh.
    stuck.time += 5_000;
    const at = looks;
    while (looks < at + 2) await new Promise((r) => setTimeout(r, 1));
    const again = await readViewing({ get: () => null, plex: plex as never, relays: relaysNow, frozen, now: t0 + 61 * 60_000 });
    assert.equal(again.seen, 'playing');
    assert.deepEqual(again.frozen, { 'cineharbor-tv-vm-stuck:9': { offset: 42 * 60_000 + 5_000, since: t0 + 61 * 60_000 } });
  } finally {
    stopRelay('vm-stuck');
  }
});

test('a paused TV followed again by the watcher is not read as playing before its first look, nor while its first looks fail', async () => {
  const pausedTl = { state: 'paused', time: 50 * 60_000, duration: 100 * 60_000, ratingKey: '7' };
  let answer: 'paused' | 'fail' = 'fail';
  let fails = 0;
  let looks = 0;
  const plex = {
    playerTimeline: async () => {
      looks++;
      if (answer === 'fail' && ++fails) throw new Error('no answer');
      return pausedTl;
    },
    reportTimeline: async () => {},
    playerCommand: async () => {},
    // CineHarbor's own last report for that TV is still listed in Plex, as playing.
    raw: async () => ({ MediaContainer: { Metadata: [{ type: 'movie', ratingKey: '7', viewOffset: 50 * 60_000, Player: { state: 'playing', machineIdentifier: 'cineharbor-tv-vm-again' } }] } }),
  };
  const look = () => readViewing({ get: () => null, plex: plex as never, relays: relaysNow, frozen: {}, now: Date.now() });
  // What the watcher does for a TV it finds paused and not followed (after a restart, a relay's 8 h, errors).
  relayProgress(plex as never, 'vm-again', 'TV', () => {}, 5);
  try {
    assert.equal((await look()).seen, 'nobody');
    // Its first looks fail: still nothing known about it.
    while (fails < 3) await new Promise((r) => setTimeout(r, 1));
    assert.equal(isFollowing('vm-again'), true);
    assert.equal((await look()).seen, 'nobody');
    // It answers: paused.
    answer = 'paused';
    const after = looks;
    while (looks < after + 2) await new Promise((r) => setTimeout(r, 1));
    assert.equal((await look()).seen, 'paused');
  } finally {
    stopRelay('vm-again');
  }
});

test('"from the start" plays a title on a TV from its beginning; otherwise it goes on from where Plex says it was stopped', async () => {
  const { playOnTv } = await import('../src/tv/tvs.ts');
  const offsets: number[] = [];
  const P = { id: 'start', name: 'Made-Up Den TV', product: 'Plex for LG', address: '192.168.0.12' };
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 41 * 60_000 + 15_000,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, _key: string, _srv: unknown, _ms: number, offset: number) => void offsets.push(offset),
    playerTimeline: async () => null,
    playerCommand: async () => {},
    reportTimeline: async () => {},
  };
  const st = new MemState();
  st.set('tvs', []);
  await playOnTv(st as never, plex as never, 'plex:start', '31', 'srv');
  stopRelay('start');
  await playOnTv(st as never, plex as never, 'plex:start', '32', 'srv', () => {}, { fromStart: true });
  stopRelay('start');
  assert.deepEqual(offsets, [41 * 60_000 + 15_000, 0]);
});

test('"From the start" tapped while the same title is still on its way to that TV is not folded into that play: it takes over and starts from the beginning', async () => {
  const { playOnTv } = await import('../src/tv/tvs.ts');
  const offsets: number[] = [];
  const P = { id: 'join', name: 'Made-Up Study TV', product: 'Plex for LG', address: '192.168.0.13' };
  let release!: () => void;
  let asked!: () => void;
  const firstAsked = new Promise<void>((r) => (asked = r));
  let polls = 0;
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 41 * 60_000,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, _key: string, _srv: unknown, _ms: number, offset: number) => void offsets.push(offset),
    playerTimeline: async () => {
      if (++polls === 1) {
        // The first play is slow (the TV is still waking): the second tap comes meanwhile.
        asked();
        await new Promise<void>((r) => (release = r));
      }
      return null;
    },
    playerCommand: async () => {},
    reportTimeline: async () => {},
  };
  const st = new MemState();
  st.set('tvs', []);
  const first = playOnTv(st as never, plex as never, 'plex:join', '77', 'srv').catch((e: Error) => e.message);
  await firstAsked;
  await playOnTv(st as never, plex as never, 'plex:join', '77', 'srv', () => {}, { fromStart: true });
  release();
  // The same title asked again: the first play's line says so, not that another title was chosen.
  assert.equal(await first, 'asked_again');
  stopRelay('join');
  assert.deepEqual(offsets, [0]);
});

test('"From the start" for the title the TV already plays takes it back to the beginning, and nothing brings it back to the old position', async () => {
  const { playOnTv } = await import('../src/tv/tvs.ts');
  const offsets: number[] = [];
  const commands: string[] = [];
  const P = { id: 'again', name: 'Made-Up Loft TV', product: 'Plex for LG', address: '192.168.0.14' };
  let time = 41 * 60_000;
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 41 * 60_000,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, _key: string, _srv: unknown, _ms: number, offset: number) => void offsets.push(offset),
    playerTimeline: async () => ({ state: 'playing', time, duration: 7_200_000, ratingKey: '77' }),
    playerCommand: async (_id: string, path: string) => {
      commands.push(path);
      const m = /seekTo\?offset=(\d+)/.exec(path);
      if (m) time = Number(m[1]);
    },
    reportTimeline: async () => {},
  };
  const st = new MemState();
  st.set('tvs', []);
  const logs: string[] = [];
  const r = await playOnTv(st as never, plex as never, 'plex:again', '77', 'srv', (m) => logs.push(m), { fromStart: true });
  assert.equal(r.name, 'Made-Up Loft TV');
  assert.deepEqual(commands.filter((c) => c.includes('seekTo')), ['/player/playback/seekTo?offset=0&type=video']);
  assert.deepEqual(offsets, [], 'not sent again: it was only taken back to 0');
  assert.ok(!logs.some((l) => l.includes('not restarted')), logs.join('\n'));
  // A moment later the TV is still where it was taken (no follower takes it back to 41 minutes).
  await new Promise((res) => setTimeout(res, 300));
  stopRelay('again');
  assert.equal(time, 0);
  // Without "From the start", the same title playing there is left alone (a second tap must not restart it).
  commands.length = 0;
  time = 41 * 60_000;
  await playOnTv(st as never, plex as never, 'plex:again', '77', 'srv');
  stopRelay('again');
  assert.deepEqual(commands.filter((c) => c.includes('seekTo')), []);
  assert.deepEqual(offsets, []);
});

test('another title tapped for the TV while "From the start" is taking it back to 0: the newer title wins, and the older play does not say "done"', async () => {
  const { playOnTv, isFollowing, relayResumeTo } = await import('../src/tv/tvs.ts');
  const P = { id: 'midseek', name: 'Made-Up Hall TV', product: 'Plex for LG', address: '192.168.0.16' };
  const sent: string[] = [];
  let pos = 41 * 60_000;
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 41 * 60_000,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, key: string, _srv: unknown, _ms: number, offset: number) => {
      sent.push(`playOn ${key} ${offset}`);
      pos = offset;
    },
    playerTimeline: async () => ({ state: 'playing', time: pos, duration: 118 * 60_000, ratingKey: '77' }),
    playerCommand: async (_id: string, path: string) => {
      // The TV is slow to take the jump back: the other title is tapped meanwhile.
      if (path.includes('seekTo?offset=0')) await new Promise((r) => setTimeout(r, 300));
      sent.push(path.replace('/player/playback/', ''));
    },
    reportTimeline: async () => {},
  };
  const st = new MemState();
  st.set('tvs', []);
  const a = playOnTv(st as never, plex as never, 'plex:midseek', '77', 'srv', () => {}, { fromStart: true }).then(() => 'done', (e: Error) => e.message);
  await new Promise((r) => setTimeout(r, 100));
  const b = playOnTv(st as never, plex as never, 'plex:midseek', '88', 'srv').then(() => 'done', (e: Error) => e.message);
  const [ra, rb] = await Promise.all([a, b]);
  try {
    assert.equal(rb, 'done');
    assert.equal(ra, 'superseded');
    assert.ok(sent.includes('playOn 88 2460000'), sent.join(', '));
    // The newer title's follower, the one that takes it to its kept position, is the one left.
    assert.equal(isFollowing('midseek'), true);
    assert.equal(relayResumeTo('midseek'), 41 * 60_000);
  } finally {
    stopRelay('midseek');
  }
});

test('"From the start" whose jump back the TV refuses is sent again from the beginning', async () => {
  const { playOnTv } = await import('../src/tv/tvs.ts');
  const offsets: number[] = [];
  const P = { id: 'refuse', name: 'Made-Up Attic TV', product: 'Plex for LG', address: '192.168.0.15' };
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 41 * 60_000,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, _key: string, _srv: unknown, _ms: number, offset: number) => void offsets.push(offset),
    playerTimeline: async () => ({ state: 'playing', time: 41 * 60_000, duration: 7_200_000, ratingKey: '78' }),
    playerCommand: async (_id: string, path: string) => {
      if (path.includes('seekTo')) throw new Error('refused');
    },
    reportTimeline: async () => {},
  };
  const st = new MemState();
  st.set('tvs', []);
  await playOnTv(st as never, plex as never, 'plex:refuse', '78', 'srv', () => {}, { fromStart: true });
  stopRelay('refuse');
  assert.deepEqual(offsets, [0]);
});

test('an Undo while the play is still on its way to the TV sends it nothing more: the play ends "undone", and a later tap plays as usual', async () => {
  const { playOnTv, undoPlay } = await import('../src/tv/tvs.ts');
  const st = new MemState();
  st.set('tvs', []);
  const P = { id: 'undo-way', name: 'Made-Up Hall TV', product: 'Plex for LG', address: '192.168.0.14' };
  const sent: string[] = [];
  let release!: () => void;
  let asked!: () => void;
  const firstAsked = new Promise<void>((r) => (asked = r));
  let polls = 0;
  const plex = {
    preferSubtitles: async () => null,
    resumeOffset: async () => 0,
    players: async () => [P],
    raw: async () => ({ MediaContainer: {} }),
    machineId: async () => 'srv',
    playOn: async (_id: string, key: string) => void sent.push(key),
    playerTimeline: async () => {
      if (++polls === 1) {
        asked();
        await new Promise<void>((r) => (release = r));
      }
      return null;
    },
    playerCommand: async () => {},
    reportTimeline: async () => {},
  };
  const job = playOnTv(st as never, plex as never, 'plex:undo-way', '61', 'srv');
  const x = job.catch((e: Error) => e.message);
  await firstAsked;
  assert.equal(undoPlay('plex:undo-way', job), true);
  release();
  assert.equal(await x, 'undone');
  assert.deepEqual(sent, []);
  // Ended: an Undo now finds nothing on its way.
  assert.equal(undoPlay('plex:undo-way', job), false);
  const done = await playOnTv(st as never, plex as never, 'plex:undo-way', '62', 'srv');
  assert.equal(done.player, 'undo-way');
  stopRelay('undo-way');
  assert.deepEqual(sent, ['62']);
});
