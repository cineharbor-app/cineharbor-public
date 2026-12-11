// The Google TV Streamer's remote: pairing with the code on the TV, the certificate kept before it is ever shown, a
// restart in the middle, a device that does not answer, and the remote's keys, against a stand-in over real TLS.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, test } from 'node:test';
import { GoogleTvRemote, type GoogleTvDeps } from '../src/tv/googletv/remote.ts';
import { GtvSocket, PAIR_PORT, tlsOptions } from '../src/tv/googletv/link.ts';
import { GoogleTvStandIn, standInCert } from './googletvstandin.ts';
import { makeClientCert } from '../src/tv/googletv/cert.ts';

const DEV = 'a1b2c3d4e5f6';
let clientId: { cert: string; key: string };
before(() => {
  clientId = makeClientCert();
  standInCert();
});

function store() {
  const m = new Map<string, unknown>();
  return { m, get: <T>(k: string) => (m.has(k) ? (structuredClone(m.get(k)) as T) : null), set: (k: string, v: unknown) => void m.set(k, structuredClone(v)) };
}
function secrets() {
  let s: { googleTvClient?: string } = {};
  return { get: () => ({ ...s }), set: (p: { googleTvClient?: string }) => void (s = { ...s, ...p }) };
}
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const stands: GoogleTvStandIn[] = [];
after(async () => Promise.all(stands.map((s) => s.stop())));
async function setup(over: Partial<GoogleTvDeps> = {}) {
  const tv = await new GoogleTvStandIn().start();
  stands.push(tv);
  const state = store();
  const sec = secrets();
  const logs: string[] = [];
  const deps: GoogleTvDeps = {
    state,
    secrets: sec,
    target: async (id) => (id === DEV ? { host: '127.0.0.1' } : null),
    // The real TLS connection, to the stand-in's ports.
    open: (host, port, id, ms) => GtvSocket.open(host, port === PAIR_PORT ? tv.pairPort : tv.remotePort, id, ms),
    makeCert: () => clientId,
    log: (l) => logs.push(l),
    ...over,
  };
  return { tv, state, sec, logs, deps, r: new GoogleTvRemote(deps) };
}
async function pairIt(s: Awaited<ReturnType<typeof setup>>) {
  assert.deepEqual(s.r.startPair(DEV), { ok: true });
  await until(() => s.r.list().attempt?.phase === 'code');
  assert.deepEqual(s.r.sendCode(DEV, s.tv.code!.toLowerCase()), { ok: true });
  await until(() => !s.r.list().attempt);
}

test("pairing: the code on the TV is typed, the TV takes it, and the device is paired; a typo is said at once and nothing is sent", async () => {
  const s = await setup();
  assert.deepEqual(s.r.startPair(DEV), { ok: true });
  // A second tap joins the same try: no second code on the TV.
  assert.deepEqual(s.r.startPair(DEV), { ok: true });
  assert.deepEqual(s.r.startPair('ffffffffffff'), { ok: false, error: 'busy_other' });
  await until(() => s.r.list().attempt?.phase === 'code');
  assert.deepEqual(s.tv.pairSeen, ['request', 'options', 'configuration']);
  // The phase is saved as it goes (a restart now is said as one).
  assert.equal(s.state.get<{ phase: string; end: string }>('googletv.lastTry')?.phase, 'code');
  // One sign wrong in the code: its check byte does not match, so nothing goes to the TV.
  const code = s.tv.code!;
  const typo = `${((parseInt(code.slice(0, 2), 16) + 1) & 0xff).toString(16).padStart(2, '0')}${code.slice(2)}`;
  assert.deepEqual(s.r.sendCode(DEV, typo), { ok: false, error: 'bad_code' });
  assert.deepEqual(s.r.sendCode(DEV, 'xyz'), { ok: false, error: 'bad_code' });
  assert.equal(s.tv.secrets, 0);
  assert.equal(s.r.list().attempt?.phase, 'code');
  assert.deepEqual(s.r.sendCode(DEV, code), { ok: true });
  await until(() => !s.r.list().attempt);
  assert.equal(s.tv.secrets, 1);
  assert.equal(s.r.list().ends[DEV]?.end, 'paired');
  assert.deepEqual(s.r.records().map((x) => x.id), [DEV]);
  assert.match(s.r.records()[0].tvKey ?? '', /^[0-9a-f]{12}$/);
  assert.equal(s.state.get<{ end: string }>('googletv.lastTry')?.end, 'paired');
  assert.equal(s.r.paired(DEV), true);
});

test('the certificate is written to the secrets store before the TV is ever shown it, and never to the state store or a log', async () => {
  const s = await setup();
  let keptWhenShown: string | undefined;
  const open = s.deps.open!;
  const r = new GoogleTvRemote({ ...s.deps, open: (h, p, id, ms) => ((keptWhenShown = s.sec.get().googleTvClient), open(h, p, id, ms)) });
  assert.equal(s.sec.get().googleTvClient, undefined);
  await pairIt({ ...s, r });
  const kept = JSON.parse(keptWhenShown ?? '{}') as { cert?: string; key?: string };
  assert.equal(kept.cert, clientId.cert);
  assert.equal(kept.key, clientId.key);
  // The stand-in saw exactly that certificate.
  assert.equal(s.tv.shown[0], clientId.cert.replace(/-----[A-Z ]+-----|\n/g, ''));
  const everything = JSON.stringify([...s.state.m.values()]) + s.logs.join('\n') + r.reportLines().join('\n');
  for (const piece of [clientId.key.split('\n')[1], clientId.cert.split('\n')[1]]) assert.ok(!everything.includes(piece));
});

test('a restart in the middle of a pairing is said as one, nothing is paired, and the next tap starts again', async () => {
  const s = await setup();
  s.r.startPair(DEV);
  await until(() => s.r.list().attempt?.phase === 'code');
  // Core goes (its connection with it); a new Core reads what was saved.
  s.tv.drop();
  const again = new GoogleTvRemote(s.deps);
  again.recover();
  assert.equal(s.state.get<{ end: string }>('googletv.lastTry')?.end, 'cut by a restart');
  assert.equal(again.list().attempt, null);
  assert.deepEqual(again.records(), []);
  assert.deepEqual(again.sendCode(DEV, s.tv.code!), { ok: false, error: 'no_try' });
  // The kept certificate is the same one next time (made once).
  const certBefore = s.sec.get().googleTvClient;
  await pairIt({ ...s, r: again });
  assert.equal(s.sec.get().googleTvClient, certBefore);
  assert.equal(again.paired(DEV), true);
});

test('a device that does not answer has told nothing: the try ends "not reached", a paired one stays paired', async () => {
  const s = await setup();
  await pairIt(s);
  const silent = new GoogleTvRemote({ ...s.deps, open: () => Promise.reject(new (class extends Error { why = 'no_answer' })()) });
  silent.startPair(DEV);
  await until(() => !silent.list().attempt);
  assert.equal(silent.list().ends[DEV]?.end, 'no_answer');
  // Not found on the network at all.
  const gone = new GoogleTvRemote({ ...s.deps, target: async () => null });
  const k = await gone.remoteKey(DEV, 'select');
  assert.deepEqual(k, { ok: false, error: 'not_found' });
  assert.equal(gone.paired(DEV), true);
  assert.deepEqual(s.r.records().map((x) => x.id), [DEV]);
});

test('a pairing port that takes the connection and never answers ends at its limit, the connection closed', async () => {
  const s = await setup();
  s.tv.answers = false;
  s.r.limits.stepMs = 200;
  s.r.startPair(DEV);
  await until(() => !s.r.list().attempt);
  assert.equal(s.r.list().ends[DEV]?.end, 'took_too_long');
  assert.match(s.state.get<{ steps: string[] }>('googletv.lastTry')!.steps.join('\n'), /connected to the pairing port/);
});

test('the remote: each tap is one key on the one connection, in order; the app keys open their app; text goes to the field', async () => {
  const s = await setup();
  await pairIt(s);
  assert.deepEqual(s.r.remoteOpen(DEV), { ok: true });
  const taps = await Promise.all(['up', 'up', 'select', 'back', 'home', 'power', 'input', 'settings'].map((k) => s.r.remoteKey(DEV, k)));
  assert.ok(taps.every((t) => t.ok));
  await until(() => s.tv.keys.length === 8);
  assert.deepEqual(s.tv.keys, [19, 19, 23, 4, 3, 26, 178, 176]);
  assert.deepEqual(await s.r.remoteKey(DEV, 'youtube'), { ok: true });
  assert.deepEqual(await s.r.remoteText(DEV, 'שלום world'), { ok: true });
  await until(() => s.tv.apps.length === 1 && s.tv.texts.length === 1);
  assert.deepEqual(s.tv.apps, ['https://www.youtube.com']);
  assert.deepEqual(s.tv.texts, ['שלום world']);
  // One connection for all of them.
  assert.equal(s.tv.remoteConnections, 1);
  assert.deepEqual(await s.r.remoteKey(DEV, 'launch_rockets'), { ok: false, error: 'bad_key' });
  assert.deepEqual(await s.r.remoteText(DEV, ''), { ok: false, error: 'bad_text' });
  s.r.remoteClose(DEV);
  const rec = s.state.get<Record<string, { closedAt: number | null; keys: Record<string, number> }>>('googletv.remote')![DEV];
  assert.notEqual(rec.closedAt, null);
  assert.equal(rec.keys.up, 2);
  assert.match(s.r.reportLines().join('\n'), /keys sent: up 2/);
});

test('a TV that no longer knows the certificate refuses it: "pair again", and the record stays until the owner acts', async () => {
  const s = await setup();
  await pairIt(s);
  s.tv.trusted = [];
  s.tv.retrust();
  const k = await s.r.remoteKey(DEV, 'select');
  assert.deepEqual(k, { ok: false, error: 'refused' });
  assert.equal(s.r.paired(DEV), true);
  assert.deepEqual(s.tv.keys, []);
});

test('the volume keys go to the LG TV of the path when the device has one; else they are the Streamer\'s own keys', async () => {
  const acts: unknown[] = [];
  const s = await setup({
    volume: { has: (id) => id === DEV, level: () => ({ level: 12, muted: false }), act: async (_id, a) => (acts.push(a), { ok: true, volume: { level: 13, muted: false } }) },
  });
  await pairIt(s);
  assert.deepEqual(await s.r.remoteKey(DEV, 'volume_up'), { ok: true, volume: { level: 13, muted: false } });
  assert.deepEqual(await s.r.remoteKey(DEV, 'mute'), { ok: true, volume: { level: 13, muted: false } });
  assert.deepEqual(acts, ['up', { mute: true }]);
  assert.deepEqual(s.tv.keys, []);
  const plain = new GoogleTvRemote({ ...s.deps, volume: undefined });
  assert.deepEqual(await plain.remoteKey(DEV, 'volume_down'), { ok: true });
  await until(() => s.tv.keys.length === 1);
  assert.deepEqual(s.tv.keys, [25]);
  plain.remoteClose(DEV);
});

test('a remote found open at a start was cut by the restart; nothing is sent, and State now has nothing left open', async () => {
  const s = await setup();
  await pairIt(s);
  s.r.remoteOpen(DEV);
  assert.equal(s.state.get<Record<string, { closedAt: number | null }>>('googletv.remote')![DEV].closedAt, null);
  const again = new GoogleTvRemote(s.deps);
  again.recover();
  const rec = s.state.get<Record<string, { closedAt: number | null; end: string }>>('googletv.remote')![DEV];
  assert.equal(rec.end, 'cut by a restart');
  s.r.stop();
});

test('the TLS options carry this Mac\'s certificate and take the TV\'s own self-signed one', () => {
  const o = tlsOptions('192.0.2.7', 6466, clientId);
  assert.equal(o.cert, clientId.cert);
  assert.equal(o.key, clientId.key);
  assert.equal(o.rejectUnauthorized, false);
  assert.equal(o.port, 6466);
});

test('State now: a line for each remote, and "!!" for a pairing or a remote saved as going on that this run is not holding', async () => {
  const { stateNow } = await import('../src/system/statenow.ts');
  const st = store();
  const line = (m: string, over: object) => stateNow({ now: 3_600_000, get: st.get, holds: [], engines: { phase: 'ready' }, ...over } as never).find((l) => l.machine === m);
  // Nothing paired, nothing going on: no line.
  assert.equal(line('Google TV remote', { googleTv: { pairing: null, paired: 0, remotes: 0 } }), undefined);
  st.set('googletvs', [{ id: DEV, pairedAt: 1000, tvKey: null }]);
  st.set('googletv.lastTry', { at: 1000, phase: 'code', end: 'in progress', steps: [] });
  const cut = line('Google TV remote', { googleTv: { pairing: null, paired: 1, remotes: 0 } })!;
  assert.match(cut.state, /paired 1/);
  assert.match(cut.broken!.join(' '), /pairing saved as going on that this run of Core is not holding/);
  const going = line('Google TV remote', { googleTv: { pairing: { phase: 'code', since: 1000, until: 181_000 }, paired: 1, remotes: 0 } })!;
  assert.deepEqual(going.broken, []);
  assert.match(going.state, /pairing: code/);
  st.set('googletv.remote', { [DEV]: { openedAt: 1, closedAt: null } });
  assert.match(line('Google TV remote', { googleTv: { pairing: { phase: 'code', since: 1, until: 2 }, paired: 1, remotes: 0 } })!.broken!.join(' '), /remote\(s\) saved as open/);
  st.set('lgremote', { 'uuid:x': { openedAt: 1, closedAt: null } });
  assert.match(line('LG remote', { lgRemote: { open: 0 } })!.broken!.join(' '), /remote\(s\) saved as open/);
  assert.deepEqual(line('LG remote', { lgRemote: { open: 1 } })!.broken, []);
});

test("a certificate whose random serial begins with a zero byte is still one OpenSSL reads (2 December 2026: about one in 512 failed with \"illegal padding\")", () => {
  // The serial's first byte drawn as 0 and its second under 0x80: written as it was, the number had a needless
  // leading zero, which DER forbids.
  const made = makeClientCert(new Date('2026-12-02T00:00:00Z'), (n) => Buffer.concat([Buffer.from([0x00, 0x12]), Buffer.alloc(n - 2, 0x34)]));
  const x = new crypto.X509Certificate(made.cert);
  assert.match(x.serialNumber, /^[1-7][0-9A-F]{15}$/, 'eight bytes, positive, with no zero byte before them');
  assert.ok(x.verify(x.publicKey), 'still signed by its own key');
});
