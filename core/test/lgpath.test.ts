// The LG TV's part of the path to the screen (screen-path-1): its inputs read from the TV (webOS
// `ssap://tv/getExternalInputList`), the input chosen (`ssap://tv/switchInput`), and the TV turned on. Against a
// stand-in TV on a loopback address of this run's own (as tvplayer.test.ts does).
import './nodocker.ts';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { lgLook, lgMuted, lgPutBack, lgReadInputs, lgSetMute, lgShowsInput, lgSwitchInput, lgTurnOn } from '../src/tv/lgpath.ts';

const net = `127.${1 + ((process.pid >> 8) % 254)}.${process.pid & 255}`;
const TV = `${net}.9`;
const asked: { uri: string; payload: unknown }[] = [];
const tv = { screen: 'Active' as string, muted: false, app: 'com.webos.app.hdmi4' as string | null, inputs: 'answer' as 'answer' | 'refuse' | 'silent' };
const server = new WebSocketServer({ host: TV, port: 3000 });
server.on('connection', (ws) => {
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'register') {
      // A key the TV no longer knows: it asks "allow?" on its screen again (a response with the prompt), as a real LG does.
      if (m.payload['client-key'] === 'forgotten-key') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { pairingType: 'PROMPT', returnValue: true } }));
      return ws.send(JSON.stringify({ type: m.payload['client-key'] === 'made-up-key' ? 'registered' : 'error', id: m.id, payload: { 'client-key': 'made-up-key' } }));
    }
    asked.push({ uri: m.uri, payload: m.payload });
    if (m.uri === 'ssap://tv/getExternalInputList' && tv.inputs === 'silent') return;
    if (m.uri === 'ssap://tv/getExternalInputList' && tv.inputs === 'refuse') return ws.send(JSON.stringify({ type: 'error', id: m.id, error: '401 insufficient permissions' }));
    if (m.uri === 'ssap://tv/getExternalInputList')
      return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, devices: [{ id: 'HDMI_1', label: 'HDMI 1', connected: true, appId: 'com.webos.app.hdmi1' }, { id: 'HDMI_4', label: 'Switcher', connected: true, appId: 'com.webos.app.hdmi4' }, { id: 'bad id!', label: 'x' }] } }));
    if (m.uri === 'ssap://com.webos.applicationManager/getForegroundAppInfo')
      return tv.app === null ? undefined : ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, appId: tv.app } }));
    if (m.uri === 'ssap://com.webos.service.tvpower/power/getPowerState' && tv.screen === 'none') return ws.send(JSON.stringify({ type: 'error', id: m.id, error: '404 no such service or method' }));
    if (m.uri === 'ssap://com.webos.service.tvpower/power/getPowerState') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, state: tv.screen } }));
    if (m.uri === 'ssap://audio/getVolume') return ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: true, volumeStatus: { volume: 12, muteStatus: tv.muted } } }));
    if (m.uri === 'ssap://audio/setMute') tv.muted = !!m.payload?.mute;
    ws.send(JSON.stringify({ type: 'response', id: m.id, payload: { returnValue: m.payload?.inputId !== 'HDMI_9' } }));
  });
});
after(() => server.close());
const REC = { id: 'uuid:lg-living', ip: TV, clientKey: 'made-up-key' };

test("the TV's inputs are read with its own labels; an id of another shape is left out", async () => {
  assert.deepEqual(await lgReadInputs(REC, 3000), { ok: true, inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher' }] });
});

test('the input is chosen by its id; one the TV refuses is said as not switched', async () => {
  assert.equal(await lgSwitchInput(REC, 'HDMI_4', 3000), true);
  assert.deepEqual(asked.at(-1), { uri: 'ssap://tv/switchInput', payload: { inputId: 'HDMI_4' } });
  assert.equal(await lgSwitchInput(REC, 'HDMI_9', 3000), false);
});

test('a TV that is on is said so; one with its screen off has it turned on; one not paired or not reachable is said so', async () => {
  tv.screen = 'Active';
  assert.equal(await lgTurnOn(REC, 3000), 'on');
  tv.screen = 'Screen Off';
  assert.equal(await lgTurnOn(REC, 3000), 'woken');
  assert.ok(asked.some((a) => a.uri === 'ssap://com.webos.service.tvpower/power/turnOnScreen'));
  assert.equal(await lgTurnOn({ ...REC, clientKey: undefined }, 3000), 'not_paired');
  const t0 = Date.now();
  assert.equal(await lgTurnOn({ ...REC, ip: `${net}.10`, macs: ['aa:bb:cc:00:11:22'] }, 1500, async () => {}, 200), 'unreachable');
  assert.ok(Date.now() - t0 < 3500);
});

test('the self-test reads the TV without changing it (its power and the app in front), mutes it and puts it back as it was', async () => {
  tv.screen = 'Active';
  assert.deepEqual(await lgLook(REC, 3000), { power: 'on', app: 'com.webos.app.hdmi4' });
  tv.screen = 'Screen Off';
  assert.deepEqual(await lgLook(REC, 3000), { power: 'screen_off', app: null });
  assert.equal(asked.filter((a) => /turnOnScreen|turnOff|launch/.test(a.uri)).length, 1, 'a look changes nothing (the one turnOnScreen is the test above)');
  assert.deepEqual(await lgLook({ ...REC, ip: `${net}.10` }, 800), { power: 'no_answer', app: null });
  assert.deepEqual(await lgLook({ ...REC, clientKey: undefined }, 800), { power: 'not_paired', app: null });
  tv.muted = false;
  assert.equal(await lgMuted(REC, 3000), false, 'read without changing it');
  assert.equal(await lgSetMute(REC, true, 3000), true);
  assert.equal(tv.muted, true);
  assert.equal(await lgMuted(REC, 3000), true);
  assert.equal(await lgSetMute(REC, false, 3000), true);
  assert.equal(tv.muted, false);
  assert.equal(await lgPutBack(REC, { off: false, app: 'com.webos.app.hdmi4' }, 3000), true);
  assert.deepEqual(asked.at(-1), { uri: 'ssap://system.launcher/launch', payload: { id: 'com.webos.app.hdmi4' } });
  assert.equal(await lgPutBack(REC, { off: true, app: null }, 3000), true);
  assert.equal(asked.at(-1)?.uri, 'ssap://system/turnOff');
});

test('what the TV shows for a path: its input, another input or app, off, or "could not tell"', async () => {
  tv.screen = 'Active';
  tv.app = 'com.webos.app.hdmi4';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'input');
  assert.equal(await lgShowsInput(REC, 'HDMI_1', 2000), 'other');
  tv.app = 'com.webos.app.netflix';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'other');
  // A TV with its picture off is still on: what it has in front decides.
  tv.screen = 'Screen Off';
  tv.app = 'com.webos.app.hdmi4';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'input');
  // A TV that answers from its standby (quick start) is off.
  tv.screen = 'Active Standby';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'off');
  tv.screen = 'Active';
  tv.app = null;
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 800), null);
  assert.equal(await lgShowsInput({ ...REC, clientKey: undefined } as never, 'HDMI_4', 800), null);
  tv.app = 'com.webos.app.hdmi4';
});

test('an older webOS with no power question is taken as on when the app in front is the input, as identify.ts does', async () => {
  tv.screen = 'none';
  tv.app = 'com.webos.app.hdmi4';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'input');
  tv.app = 'com.webos.app.netflix';
  assert.equal(await lgShowsInput(REC, 'HDMI_4', 2000), 'other');
  tv.screen = 'Active';
  tv.app = 'com.webos.app.hdmi4';
});

test('why reading the inputs failed is told apart: not paired, not reached, refused, or no answer to the question', async () => {
  tv.inputs = 'answer';
  assert.deepEqual(await lgReadInputs(REC, 3000), { ok: true, inputs: [{ id: 'HDMI_1', label: 'HDMI 1' }, { id: 'HDMI_4', label: 'Switcher' }] });
  // No kept key, a key the TV refuses, a key the TV no longer knows (it asks "allow?" again): not paired, said at once.
  assert.deepEqual(await lgReadInputs({ ...REC, clientKey: undefined }, 3000), { ok: false, why: 'not_paired' });
  assert.deepEqual(await lgReadInputs({ ...REC, clientKey: 'other-key' }, 3000), { ok: false, why: 'not_paired' });
  let t0 = Date.now();
  assert.deepEqual(await lgReadInputs({ ...REC, clientKey: 'forgotten-key' }, 3000), { ok: false, why: 'not_paired' });
  assert.ok(Date.now() - t0 < 1500, 'a TV asking "allow?" again is not waited on');
  // Nobody at the address.
  assert.deepEqual(await lgReadInputs({ ...REC, ip: `${net}.10` }, 1500), { ok: false, why: 'unreachable' });
  // Connected, and the TV refused the question.
  tv.inputs = 'refuse';
  assert.deepEqual(await lgReadInputs(REC, 3000), { ok: false, why: 'refused' });
  // Connected, and the question never answered: within the one limit for the whole read.
  tv.inputs = 'silent';
  t0 = Date.now();
  assert.deepEqual(await lgReadInputs(REC, 1200), { ok: false, why: 'no_reply' });
  assert.ok(Date.now() - t0 < 2000, 'the read keeps to its limit');
  tv.inputs = 'answer';
});
