// The LG TV's own volume for the mini player (cast-lgvol): of a play by Google Cast or AirPlay through the path's LG,
// and of the LG's own play. Every step is the level asked outright (`ssap://audio/setVolume`), safe to send again when
// an answer was lost, never the relative `volumeUp` / `volumeDown`; mute by `setMute`; the level read back
// (`getVolume`). Against a stand-in TV on a loopback address of this run's own.
import './nodocker.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { bumpVolume, lgVolumeMute, lgVolumeRead, lgVolumeSet } from '../src/tv/remote.ts';

const net = `127.${1 + ((process.pid >> 8) % 254)}.${process.pid & 255}`;
const TV = `${net}.11`;
const asked: { uri: string; payload: unknown }[] = [];
const lg = { volume: 20, muted: false, loseAnswer: 0 };
const server = new WebSocketServer({ host: TV, port: 3000 });
server.on('connection', (ws) => {
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'register') return ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'made-up-key' } }));
    asked.push({ uri: m.uri, payload: m.payload });
    if (m.uri === 'ssap://audio/volumeUp') lg.volume++;
    if (m.uri === 'ssap://audio/volumeDown') lg.volume--;
    if (m.uri === 'ssap://audio/setVolume') lg.volume = m.payload.volume;
    if (m.uri === 'ssap://audio/setMute') lg.muted = m.payload.mute;
    // Taken, and its answer lost with the connection (Wi-Fi dropping a moment): the sender tries once more.
    if (m.uri !== 'ssap://audio/getVolume' && lg.loseAnswer > 0) {
      lg.loseAnswer--;
      return ws.terminate();
    }
    const payload = m.uri === 'ssap://audio/getVolume' ? { returnValue: true, volumeStatus: { volume: lg.volume, muteStatus: lg.muted } } : { returnValue: true };
    ws.send(JSON.stringify({ type: 'response', id: m.id, payload }));
  });
});
after(() => {
  for (const c of server.clients) c.terminate();
  server.close();
});
const REC = { id: 'uuid:lg-den', ip: TV, clientKey: 'made-up-key' };
const uris = () => asked.splice(0).map((a) => a.uri.replace('ssap://audio/', ''));

test("a step is the TV's level asked outright, read back as the TV's own number", async () => {
  assert.deepEqual(await lgVolumeSet(REC as never, 21, new AbortController().signal), { level: 21, muted: false });
  assert.deepEqual(uris(), ['setVolume', 'getVolume']);
});

test('a step whose answer was lost and is sent again moves the volume once, not twice', async () => {
  lg.volume = 20;
  lg.loseAnswer = 1;
  assert.deepEqual(await lgVolumeSet(REC as never, 21, new AbortController().signal), { level: 21, muted: false });
  assert.equal(lg.volume, 21);
  assert.deepEqual(uris(), ['setVolume', 'setVolume', 'getVolume']);
});

test('a step given up on is never sent', async () => {
  const stop = new AbortController();
  stop.abort();
  assert.equal(await lgVolumeSet(REC as never, 30, stop.signal), null);
  assert.equal(await lgVolumeMute(REC as never, true, stop.signal), null);
  assert.deepEqual(uris(), []);
  assert.equal(lg.volume, 21);
});

test("the LG's own play's volume taps are the level asked outright too, quick taps added up", async () => {
  lg.volume = 20;
  const all = await Promise.all([bumpVolume(REC as never, 1), bumpVolume(REC as never, 1)]);
  assert.ok(all.every((v) => v?.level === 22), JSON.stringify(all));
  assert.deepEqual(uris(), ['getVolume', 'setVolume', 'getVolume']);
  assert.equal(await bumpVolume(REC as never, -1).then((v) => v?.level), 21);
  assert.deepEqual(uris(), ['getVolume', 'setVolume', 'getVolume'], 'never the relative volumeDown');
});

test("mute is the TV's own, and the level is read on its own", async () => {
  assert.deepEqual(await lgVolumeMute(REC as never, true, new AbortController().signal), { level: 21, muted: true });
  assert.deepEqual(uris(), ['setMute', 'getVolume']);
  assert.deepEqual(await lgVolumeRead(REC as never), { level: 21, muted: true });
});
