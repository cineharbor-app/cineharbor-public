// The LG TV's remote in Settings: buttons through the TV's pointer socket (a real WebSocket server here), the rest as
// webOS requests on the one kept connection; each tap sent once, a TV that does not answer said plainly.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { buttonLine, LgRemote, moveLine, openPointer, type LgRemoteDeps } from '../src/tv/lgremote.ts';
import type { TvRecord } from '../src/tv/records.ts';

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
const TV: TvRecord = { id: 'uuid:tv-one', ip: '192.0.2.10', clientKey: 'k', macs: ['00:11:22:33:44:55'] };
const servers: WebSocketServer[] = [];
after(() => servers.forEach((s) => s.close()));

/** A pointer socket on this machine that writes down every line it gets. */
async function pointerServer() {
  const got: string[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  servers.push(wss);
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => ws.on('message', (d) => got.push(String(d))));
  return { got, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/resources/abc/netinput.pointer.sock`, wss };
}
function setup(over: Partial<LgRemoteDeps> & { answers?: Record<string, unknown>; fail?: Error } = {}) {
  const asked: { uri: string; payload: unknown }[] = [];
  let conns = 0;
  const drops: string[] = [];
  const state = store();
  const deps: LgRemoteDeps = {
    tv: (id) => (id === TV.id ? TV : null),
    conn: async () => {
      conns++;
      if (over.fail) throw over.fail;
      return {
        request: async <T>(uri: string, payload: Record<string, unknown> = {}) => {
          asked.push({ uri, payload });
          return ((over.answers ?? {})[uri] ?? {}) as T;
        },
      } as never;
    },
    drop: (id) => drops.push(id),
    turnOn: async () => 'woken',
    state,
    log: () => {},
    ...over,
  };
  return { r: new LgRemote(deps), asked, conns: () => conns, drops, state };
}

test('the buttons go through the pointer socket the TV gives, one line each, in the order tapped, on one socket', async () => {
  const p = await pointerServer();
  const s = setup({ answers: { 'ssap://com.webos.service.networkinput/getPointerInputSocket': { socketPath: p.url }, 'ssap://com.webos.service.tvpower/power/getPowerState': { state: 'Active' } }, socket: openPointer });
  assert.deepEqual(await s.r.open(TV.id), { ok: true, screen: 'on' });
  const taps = await Promise.all(['up', 'ok', 'back', 'home', 'n7', 'red', 'vol_up', 'ch_down', 'settings'].map((k) => s.r.button(TV.id, k)));
  assert.ok(taps.every((t) => t.ok));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(p.got, ['UP', 'ENTER', 'BACK', 'HOME', '7', 'RED', 'VOLUMEUP', 'CHANNELDOWN', 'MENU'].map((n) => `type:button\nname:${n}\n\n`));
  // One pointer socket, asked for once.
  assert.equal(p.wss.clients.size, 1);
  assert.equal(s.asked.filter((a) => a.uri.endsWith('getPointerInputSocket')).length, 1);
  assert.deepEqual(await s.r.button(TV.id, 'self_destruct'), { ok: false, error: 'bad_key' });
  // The touch pad: a move (each side kept to 100 a step), a tap.
  await s.r.pad(TV.id, { move: { dx: 12.4, dy: -400 } });
  await s.r.pad(TV.id, { click: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(p.got.slice(-2), ['type:move\ndx:12\ndy:-100\ndown:0\n\n', 'type:click\n\n']);
  s.r.close(TV.id);
  assert.equal(s.r.openCount(), 0);
});

test('the lines are those the webOS pointer socket takes', () => {
  assert.equal(buttonLine('ff'), 'type:button\nname:FASTFORWARD\n\n');
  assert.equal(buttonLine('quick'), 'type:button\nname:QMENU\n\n');
  assert.equal(moveLine(3, 4), 'type:move\ndx:3\ndy:4\ndown:0\n\n');
});

test('turn off, an input and an app from the lists the TV gave, and text for its keyboard: each one request, sent once', async () => {
  const s = setup({
    answers: {
      'ssap://tv/getExternalInputList': { devices: [{ id: 'HDMI_1', label: 'Box', connected: true }, { id: 'bad id!', label: 'x' }] },
      'ssap://com.webos.applicationManager/listLaunchPoints': { launchPoints: [{ id: 'cdp-30', title: 'Plex' }, { id: 'youtube.leanback.v4', title: 'YouTube' }] },
    },
  });
  assert.deepEqual(await s.r.inputs(TV.id), { ok: true, inputs: [{ id: 'HDMI_1', label: 'Box', connected: true }] });
  assert.deepEqual(await s.r.input(TV.id, 'HDMI_1'), { ok: true, answer: {} });
  // Only what the TV listed.
  assert.deepEqual(await s.r.input(TV.id, 'HDMI_9'), { ok: false, error: 'not_listed' });
  assert.equal((await s.r.apps(TV.id)).ok, true);
  assert.deepEqual(await s.r.launch(TV.id, 'cdp-30'), { ok: true, answer: {} });
  assert.deepEqual(await s.r.launch(TV.id, 'com.other'), { ok: false, error: 'not_listed' });
  await s.r.text(TV.id, 'שלום');
  await s.r.enter(TV.id);
  await s.r.backspace(TV.id);
  await s.r.powerOff(TV.id);
  assert.deepEqual(
    s.asked.map((a) => [a.uri.replace('ssap://', ''), a.payload]),
    [
      ['tv/getExternalInputList', {}],
      ['tv/switchInput', { inputId: 'HDMI_1' }],
      ['com.webos.applicationManager/listLaunchPoints', {}],
      ['system.launcher/launch', { id: 'cdp-30' }],
      ['com.webos.service.ime/insertText', { text: 'שלום', replace: 0 }],
      ['com.webos.service.ime/sendEnterKey', {}],
      ['com.webos.service.ime/deleteCharacters', { count: 1 }],
      ['system/turnOff', {}],
    ],
  );
  assert.deepEqual(await s.r.text(TV.id, ''), { ok: false, error: 'bad_text' });
});

test('a TV that does not answer is "off or away", never unpaired; a request is not sent again; Turn on only with its network card known', async () => {
  const s = setup({ fail: new Error('tv_unreachable: nobody there') });
  assert.deepEqual(await s.r.open(TV.id), { ok: false, error: 'tv_off', canWake: true });
  assert.deepEqual(await s.r.button(TV.id, 'up'), { ok: false, error: 'tv_off' });
  assert.deepEqual(await s.r.powerOff(TV.id), { ok: false, error: 'tv_off' });
  // Each tap reached for the connection once: no second try of its own.
  assert.equal(s.conns(), 3);
  assert.deepEqual(await s.r.turnOn(TV.id), { ok: true, end: 'woken' });
  const noMac = setup({ tv: () => ({ ...TV, macs: [] }), fail: new Error('tv_unreachable') });
  assert.deepEqual(await noMac.r.open(TV.id), { ok: false, error: 'tv_off', canWake: false });
  assert.deepEqual(await noMac.r.turnOn(TV.id), { ok: false, error: 'no_wake' });
  // A TV not paired here.
  assert.deepEqual(await s.r.button('uuid:other', 'up'), { ok: false, error: 'not_paired' });
});

test('a remote saved as open at a start was cut by the restart; the report names TVs by their place only', async () => {
  const s = setup();
  await s.r.open(TV.id);
  const again = new LgRemote({ tv: () => TV, conn: async () => ({}) as never, drop: () => {}, turnOn: async () => 'on', state: s.state, log: () => {} });
  again.recover();
  assert.equal(s.state.get<Record<string, { end: string }>>('lgremote')![TV.id].end, 'cut by a restart');
  const lines = again.reportLines([TV.id]).join('\n');
  assert.match(lines, /LG TV 1: last opened/);
  assert.ok(!lines.includes(TV.id) && !lines.includes(TV.ip));
  s.r.stop();
});

test('the routes: a TV not in the list is refused, a failure has its code, and the TV\'s own answer is never passed on', async () => {
  const Fastify = (await import('fastify')).default;
  const { remoteRoutes } = await import('../src/routes/remotes.ts');
  const s = setup({ answers: { 'ssap://system/turnOff': { returnValue: true, secret: 'x' } } });
  const off = setup({ fail: new Error('tv_unreachable') });
  const app = Fastify();
  await app.register(remoteRoutes, { googleTv: { list: () => ({}) } as never, lg: s.r, lgIds: () => [TV.id] });
  const res = await app.inject({ method: 'POST', url: `/api/lgremote/${encodeURIComponent(TV.id)}/power-off` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
  assert.equal((await app.inject({ method: 'POST', url: '/api/lgremote/uuid%3Aother/power-off' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/api/lgremote/${encodeURIComponent(TV.id)}/button`, payload: { key: 'nope' } })).statusCode, 400);
  await app.close();
  const app2 = Fastify();
  await app2.register(remoteRoutes, { googleTv: { list: () => ({}) } as never, lg: off.r, lgIds: () => [TV.id] });
  const r2 = await app2.inject({ method: 'POST', url: `/api/lgremote/${encodeURIComponent(TV.id)}/open` });
  assert.equal(r2.statusCode, 502);
  assert.deepEqual(r2.json(), { ok: false, error: 'tv_off', canWake: true });
  // A Google TV's id must be a mark.
  assert.equal((await app2.inject({ method: 'POST', url: '/api/googletvs/not-a-mark/pair' })).statusCode, 400);
  await app2.close();
});
