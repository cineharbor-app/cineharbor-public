// The pairing machine of the Apple TVs (src/tv/appletv/pairing.ts), driven against the stand-in Apple TV of
// test/appletvstandin.ts on this machine. The "network" is made-up Bonjour answers that point at the stand-in; the
// state store and the secrets store are maps. Every name, identifier and address here is made up.
import './nodocker.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { StandInAppleTv, type Script } from './appletvstandin.ts';
import { AppleTvPairing, addressForm, matchBoxes, type AppleTvRecord, type LastTry } from '../src/tv/appletv/pairing.ts';
const DAY_MS = 24 * 3600_000;
import { AppleTvLook } from '../src/tv/appletv/mdns.ts';
import { appleTvLines } from '../src/tv/appletv/report.ts';
import { appleTvRoutes } from '../src/routes/appletv.ts';
import { formatStateNow, stateNow } from '../src/system/statenow.ts';
import { SelfTest, wayWorked, type PlexMark } from '../src/tv/selftest.ts';
import { selfTestDriver, selfTestScreens, type WaysDeps } from '../src/tv/selftestways.ts';

const unhandled: unknown[] = [];
process.on('unhandledRejection', (e) => unhandled.push(e));
after(() => assert.deepEqual(unhandled, [], 'a promise was rejected with nobody listening'));

// --- a made-up network ----------------------------------------------------------------------------------------------
const u16 = (n: number) => Buffer.from([(n >> 8) & 255, n & 255]);
const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const dnsName = (labels: string[]) => Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
const rr = (name: Buffer, type: number, data: Buffer) => Buffer.concat([name, u16(type), u16(0x8001), u32(120), u16(data.length), data]);
const txt = (pairs: string[]) => Buffer.concat(pairs.map((p) => Buffer.concat([Buffer.from([Buffer.byteLength(p)]), Buffer.from(p)])));
// Put together here, so no text in this file looks like an address.
const HOME = [127, 0, 0, 1];
const HOME_TEXT = HOME.join('.');
interface NetBox {
  name: string;
  host: string;
  port: number;
  model?: string;
  flags?: string;
  /** What the box says tells it from another (made-up values). */
  psi?: string;
  deviceid?: string;
  /** Says no address (as a box whose address record was lost). */
  nowhere?: boolean;
  /** The address it gives (default: HOME). */
  ip?: number[];
}
/** Everything one made-up Apple TV answers the look with. */
function answerOf(b: NetBox): Buffer {
  const host = dnsName([b.host, 'local']);
  const rrs: Buffer[] = [];
  const companion = dnsName([b.name, '_companion-link', '_tcp', 'local']);
  rrs.push(rr(dnsName(['_companion-link', '_tcp', 'local']), 12, companion), rr(companion, 16, txt([`rpMd=${b.model ?? 'AppleTV14,1'}`, `rpFl=${b.flags ?? '0x36782'}`, 'rpVr=715.2', 'rpHA=45efecc5211c', 'rpBA=1A:2B:3C:4D:5E:6F'])));
  rrs.push(rr(companion, 33, Buffer.concat([u16(0), u16(0), u16(b.port), host])));
  const airplay = dnsName([b.name, '_airplay', '_tcp', 'local']);
  rrs.push(rr(dnsName(['_airplay', '_tcp', 'local']), 12, airplay), rr(airplay, 16, txt([`model=${b.model ?? 'AppleTV14,1'}`, 'osvers=27.2', ...(b.psi ? [`psi=${b.psi}`] : []), ...(b.deviceid ? [`deviceid=${b.deviceid}`] : [])])));
  rrs.push(rr(airplay, 33, Buffer.concat([u16(0), u16(0), u16(7000), host])));
  if (!b.nowhere) rrs.push(rr(host, 1, Buffer.from(b.ip ?? HOME)));
  return Buffer.concat([u16(0), u16(0x8400), u16(0), u16(rrs.length), u16(0), u16(0), ...rrs]);
}
const DEN_PSI = 'A1B2C3D4-1111-4222-8333-444455556666';
const DEN_DEVICE = '58:D3:49:AA:BB:01';
const STUDY_PSI = 'B2C3D4E5-2222-4333-8444-555566667777';

interface World {
  p: AppleTvPairing;
  state: Map<string, unknown>;
  secrets: Map<string, string>;
  logs: string[];
  /** The boxes that answer the next look. */
  net: NetBox[];
  looks: number;
  clock: { t: number };
  /** The machine's insides a test may reach. */
  inner: { limits: Record<string, number>; pause: (ms: number) => Promise<void>; seen: unknown };
}
function world(net: NetBox[], stores?: { state: Map<string, unknown>; secrets: Map<string, string> }): World {
  const state = stores?.state ?? new Map<string, unknown>();
  const secrets = stores?.secrets ?? new Map<string, string>();
  const logs: string[] = [];
  const w = { net, looks: 0 } as World;
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => {
    w.looks++;
    return { ports: 1, packets: w.net.map(answerOf) };
  };
  const clock = { t: Date.parse('2026-11-16T10:00:00Z') };
  const p = new AppleTvPairing({
    state: { get: <T>(k: string) => (state.has(k) ? (JSON.parse(JSON.stringify(state.get(k))) as T) : null), set: (k, v) => void state.set(k, JSON.parse(JSON.stringify(v))) },
    secrets: { get: () => Object.fromEntries(secrets), set: (patch) => void Object.entries(patch).forEach(([k, v]) => (v ? secrets.set(k, String(v)) : secrets.delete(k))) },
    look,
    log: (l) => void logs.push(l),
  });
  const inner = p as unknown as World['inner'] & { now: () => number };
  inner.now = () => clock.t;
  inner.pause = async () => {};
  Object.assign(w, { p, state, secrets, logs, clock, inner });
  return w;
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 8000) {
  for (const t0 = Date.now(); !ok(); await tick()) if (Date.now() - t0 > ms) assert.fail(`waited ${ms} ms for: ${what}`);
}
async function standIn(script: Partial<Script> = {}) {
  const tv = new StandInAppleTv({ pin: '7391', ...script });
  await tv.start();
  return tv;
}
async function closed(tv: StandInAppleTv) {
  for (let i = 0; i < 100 && tv.open; i++) await tick();
  assert.equal(tv.open, 0, 'a connection to the box was left open');
}
const den = (tv: StandInAppleTv, more: Partial<NetBox> = {}): NetBox => ({ name: 'Den Apple TV', host: 'Den-Apple-TV', port: tv.port, psi: DEN_PSI, deviceid: DEN_DEVICE, ...more });
const study = (tv: StandInAppleTv, more: Partial<NetBox> = {}): NetBox => ({ name: 'Study Apple TV', host: 'Study-Apple-TV', port: tv.port, psi: STUDY_PSI, model: 'AppleTV11,1', ...more });
const boxNamed = (w: World, name: string) => w.p.list().boxes.find((b) => b.name === name)!;
const records = (w: World) => (w.state.get('appletvs') ?? []) as AppleTvRecord[];
const lastTry = (w: World) => w.state.get('appletv.lastTry') as LastTry;
/** Looks, taps Pair on the box of this name, and waits until its code is "on the TV". */
async function toCode(w: World, name: string) {
  await w.p.look();
  const id = boxNamed(w, name).id;
  const r = w.p.startPair(id);
  assert.ok(r.ok, JSON.stringify(r));
  await until('the code to be asked for', () => w.p.list().pairing?.state === 'code' || !w.p.list().pairing);
  return { id, try: r.ok ? r.try : '' };
}
async function pairDen(w: World, tv: StandInAppleTv) {
  const { id, try: token } = await toCode(w, 'Den Apple TV');
  assert.deepEqual(w.p.sendCode(id, token, tv.script.pin), { ok: true, state: 'verifying' });
  await until('the pairing to end', () => !w.p.list().pairing);
  await until('the check after it', () => !!records(w)[0]?.check);
  return id;
}

// --- the way through ------------------------------------------------------------------------------------------------
test('a box goes: found, asked (the code is on the TV), the code typed, checked, paired; and the keys are proven right after', async () => {
  const tv = await standIn();
  const w = world([den(tv), study(tv)]);
  assert.equal(w.p.list().look, 'never');
  await w.p.look();
  const list = w.p.list();
  assert.equal(list.look, 'ok');
  assert.deepEqual(list.boxes.map((b) => [b.name, b.model, b.kind?.name, b.found, b.canPair, b.paired]), [
    ['Den Apple TV', 'AppleTV14,1', 'Apple TV 4K (3rd generation)', true, 'yes', false],
    ['Study Apple TV', 'AppleTV11,1', 'Apple TV 4K (2nd generation)', true, 'yes', false],
  ]);
  assert.equal(tv.connections, 0, 'a look connects to no box');
  const id = list.boxes[0].id;
  assert.match(id, /^[0-9a-f]{12}$/);

  const started = w.p.startPair(id);
  assert.ok(started.ok && started.state === 'asking' && !started.joined);
  // Answered at once: the box was not even reached yet.
  assert.equal(tv.codesShown, 0);
  assert.equal(w.p.list().pairing?.state, 'asking');
  assert.equal(lastTry(w).end, 'in progress');
  await until('the code on the TV', () => w.p.list().pairing?.state === 'code');
  assert.equal(tv.codesShown, 1);
  const waiting = boxNamed(w, 'Den Apple TV').pairing!;
  assert.equal(waiting.until - waiting.since, 180_000, 'the code may wait three minutes');

  assert.deepEqual(w.p.sendCode(id, started.ok ? started.try : '', '7391'), { ok: true, state: 'verifying' });
  assert.equal(w.p.list().pairing?.state, 'verifying');
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired);
  const box = boxNamed(w, 'Den Apple TV');
  assert.equal(box.pairing, null);
  assert.equal(box.last?.end, 'paired');
  assert.equal(box.pairedAt, w.clock.t);
  assert.equal(w.p.list().pairing, null);
  // The check with the new keys, on a connection of its own; no second code.
  await until('the check after the pairing', () => boxNamed(w, 'Den Apple TV').check?.result === 'good');
  assert.deepEqual(tv.heard, ['M1', 'M3', 'M5', 'V1', 'V3']);
  assert.equal(tv.codesShown, 1);
  assert.equal(tv.connections, 2);
  // What is kept: the keys in the secrets store, the record beside them in the state store, the try's steps.
  const rec = records(w)[0];
  assert.deepEqual(Object.keys(rec).sort(), ['check', 'host', 'id', 'marks', 'model', 'pairedAt']);
  assert.equal(rec.id, id);
  assert.equal(rec.model, 'AppleTV14,1');
  assert.deepEqual(Object.keys(JSON.parse(w.secrets.get('appleTvPairings')!)), [id]);
  assert.equal(lastTry(w).end, 'paired');
  assert.ok(lastTry(w).steps.includes('paired: the keys are saved'));
  assert.deepEqual(w.logs, ['Apple TV pairing: started', 'Apple TV pairing: the code is on the TV', 'Apple TV pairing: paired', 'Apple TV pairing: check: good']);
  // The other box is as it was.
  assert.equal(boxNamed(w, 'Study Apple TV').paired, false);
  await closed(tv);
  await tv.stop();
});

// --- two taps, two devices ------------------------------------------------------------------------------------------
test('a second tap on Pair joins the pairing going on (the TV shows one code, not two); another box is refused in plain words', async () => {
  const tv = await standIn();
  const other = await standIn();
  const w = world([den(tv), study(other)]);
  await w.p.look();
  const a = w.p.startPair(boxNamed(w, 'Den Apple TV').id);
  const b = w.p.startPair(boxNamed(w, 'Den Apple TV').id);
  assert.ok(a.ok && b.ok && b.joined && a.try === b.try);
  assert.deepEqual(w.p.startPair(boxNamed(w, 'Study Apple TV').id), { ok: false, error: 'busy_other' });
  await until('the code', () => w.p.list().pairing?.state === 'code');
  const c = w.p.startPair(boxNamed(w, 'Den Apple TV').id);
  assert.ok(c.ok && c.joined && c.state === 'code');
  assert.deepEqual(w.p.startPair(boxNamed(w, 'Study Apple TV').id), { ok: false, error: 'busy_other' });
  await tick(50);
  assert.equal(tv.codesShown, 1);
  assert.equal(tv.connections, 1);
  assert.equal(other.connections, 0);
  // The code sent twice (two devices): the first is checked, the second is told so; a code that is no code changes nothing.
  const id = boxNamed(w, 'Den Apple TV').id;
  assert.deepEqual(w.p.sendCode(id, undefined, '12a4'), { ok: false, error: 'bad_code' });
  assert.deepEqual(w.p.sendCode(id, undefined, '12345'), { ok: false, error: 'bad_code' });
  assert.equal(w.p.list().pairing?.state, 'code');
  assert.deepEqual(w.p.sendCode(id, undefined, '7391'), { ok: true, state: 'verifying' });
  assert.deepEqual(w.p.sendCode(id, undefined, '7391'), { ok: false, error: 'already' });
  assert.deepEqual(w.p.cancel(id), { ok: false, error: 'already' });
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired);
  assert.equal(tv.heard.filter((h) => h === 'M3').length, 1);
  // Now the other box may be paired.
  assert.ok(w.p.startPair(boxNamed(w, 'Study Apple TV').id).ok);
  w.p.stop();
  await closed(tv);
  await closed(other);
  await tv.stop();
  await other.stop();
});

// --- every way it fails -----------------------------------------------------------------------------------------------
test('a wrong code fails in plain words and keeps nothing; Pair again shows a new code and the right one then pairs', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const first = await toCode(w, 'Den Apple TV');
  w.p.sendCode(first.id, first.try, '0000');
  await until('the failure', () => !w.p.list().pairing);
  const box = boxNamed(w, 'Den Apple TV');
  assert.deepEqual([box.paired, box.last?.end, box.last?.error, box.last?.try], [false, 'failed', 'wrong_code', first.try]);
  assert.equal(w.secrets.has('appleTvPairings'), false);
  assert.deepEqual(records(w), []);
  assert.equal(lastTry(w).end, 'wrong_code');
  await closed(tv);
  // No new code by itself: only the next tap asks for one.
  await tick(50);
  assert.equal(tv.codesShown, 1);
  await pairDen(w, tv);
  assert.equal(tv.codesShown, 2);
  assert.equal(boxNamed(w, 'Den Apple TV').paired, true);
  await closed(tv);
  await tv.stop();
});

test('a code nobody types runs out after its time: the connection is closed, the page is told, nothing is kept', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  w.inner.limits.codeMs = 120;
  const { id } = await toCode(w, 'Den Apple TV');
  assert.equal(tv.open, 1);
  await until('the time to run out', () => !w.p.list().pairing);
  assert.equal(boxNamed(w, 'Den Apple TV').last?.error, 'took_too_long');
  assert.deepEqual(w.p.sendCode(id, undefined, '7391'), { ok: false, error: 'gone' });
  await closed(tv);
  assert.deepEqual(tv.heard, ['M1']);
  await tv.stop();
});

test('Cancel closes the connection (the code leaves the TV) and is not shown as a failure', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const { id } = await toCode(w, 'Den Apple TV');
  assert.deepEqual(w.p.cancel(id), { ok: true });
  assert.equal(w.p.list().pairing, null);
  assert.equal(boxNamed(w, 'Den Apple TV').last?.end, 'cancelled');
  assert.equal(lastTry(w).end, 'cancelled');
  await closed(tv);
  // Cancelled while still asking: whatever connects afterwards is closed at once and shows no code that stays.
  const slow = await standIn({ slowMs: 150 });
  const w2 = world([den(slow)]);
  await w2.p.look();
  const id2 = boxNamed(w2, 'Den Apple TV').id;
  w2.p.startPair(id2);
  w2.p.cancel(id2);
  await tick(300);
  assert.equal(w2.p.list().pairing, null);
  await closed(slow);
  await tv.stop();
  await slow.stop();
});

test('the box closing its side while the code waits (dismissed on the TV) ends the pairing as that', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  await toCode(w, 'Den Apple TV');
  tv.hangUp();
  await until('the end', () => !w.p.list().pairing);
  assert.equal(boxNamed(w, 'Den Apple TV').last?.error, 'closed');
  assert.ok(lastTry(w).steps.includes('the box closed the connection'));
  await tv.stop();
});

const FAILS: [string, Partial<Script>, string][] = [
  ['the box closes the connection as soon as it is reached', { closeAt: 'connect' }, 'closed'],
  ['the box closes the connection at the first message', { closeAt: 'M1' }, 'closed'],
  ['the box never answers the first message', { silentAt: 'M1' }, 'box_no_answer'],
  ['the box answers with something that is not the protocol', { garbageAt: 'M1' }, 'garbage'],
  ['the box answers with a frame of 16 MB', { oversizeAt: 'M1' }, 'garbage'],
  ['the box says pairing is not allowed', { errorAt: { step: 'M1', code: 6 } }, 'not_allowed'],
  ['the box says too many tries', { errorAt: { step: 'M1', code: 5 } }, 'too_many'],
  ['the box says it is busy with another pairing', { errorAt: { step: 'M1', code: 7 } }, 'busy'],
];
for (const [what, script, error] of FAILS)
  test(`asking for a code when ${what} fails as "${error}", with the connection closed and no code waited for`, async () => {
    const tv = await standIn(script);
    const w = world([den(tv)]);
    w.inner.limits.stepMs = 250;
    await w.p.look();
    const id = boxNamed(w, 'Den Apple TV').id;
    assert.ok(w.p.startPair(id).ok);
    await until('the end', () => !w.p.list().pairing);
    const box = boxNamed(w, 'Den Apple TV');
    assert.deepEqual([box.last?.end, box.last?.error, box.paired], ['failed', error, false]);
    assert.equal(lastTry(w).end, error);
    assert.deepEqual(w.logs.slice(-1), [`Apple TV pairing: failed: ${error}`]);
    await closed(tv);
    await tv.stop();
  });

const LATE: [string, Partial<Script>, string][] = [
  ['the box closes the connection when the code arrives', { closeAt: 'M3' }, 'closed'],
  ['the box goes silent after the code', { silentAt: 'M3' }, 'box_no_answer'],
  ['the box answers the code with nonsense', { garbageAt: 'M3' }, 'garbage'],
  ['the box closes the connection at the exchange of keys', { closeAt: 'M5' }, 'closed'],
  ['the box answers the exchange of keys with a frame of 16 MB', { oversizeAt: 'M5' }, 'garbage'],
  ['what answers did not know the code', { badProof: true }, 'box_did_not_know_code'],
  ['the box holds as many paired devices as it takes', { errorAt: { step: 'M5', code: 4 } }, 'full'],
];
for (const [what, script, error] of LATE)
  test(`after the code is typed, when ${what}, the pairing fails as "${error}" and nothing is kept`, async () => {
    const tv = await standIn(script);
    const w = world([den(tv)]);
    w.inner.limits.stepMs = 250;
    const { id, try: token } = await toCode(w, 'Den Apple TV');
    w.p.sendCode(id, token, '7391');
    await until('the end', () => !w.p.list().pairing);
    assert.equal(boxNamed(w, 'Den Apple TV').last?.error, error);
    assert.equal(boxNamed(w, 'Den Apple TV').paired, false);
    assert.equal(w.secrets.has('appleTvPairings'), false);
    assert.deepEqual(records(w), []);
    await closed(tv);
    await tv.stop();
  });

test('"too many wrong codes, wait" is shown with its seconds, and Pair is refused until they have passed', async () => {
  const tv = await standIn({ errorAt: { step: 'M3', code: 3, backOff: 300 } });
  const w = world([den(tv)]);
  const { id, try: token } = await toCode(w, 'Den Apple TV');
  w.p.sendCode(id, token, '7391');
  await until('the end', () => !w.p.list().pairing);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').last?.error, boxNamed(w, 'Den Apple TV').last?.seconds], ['wait', 300]);
  w.clock.t += 100_000;
  assert.deepEqual(w.p.startPair(id), { ok: false, error: 'wait', seconds: 200 });
  assert.equal(tv.codesShown, 1);
  // Still shown after the usual ten minutes of an end, as long as the wait lasts; then Pair works again.
  w.clock.t += 201_000;
  tv.script.errorAt = undefined;
  assert.ok(w.p.startPair(id).ok);
  w.p.stop();
  await closed(tv);
  await tv.stop();
});

test('a box that says pairing is switched off is not even connected to, and one nobody saw cannot be asked', async () => {
  const tv = await standIn();
  const w = world([den(tv, { flags: '0x36786' })]);
  await w.p.look();
  const box = boxNamed(w, 'Den Apple TV');
  assert.equal(box.canPair, 'off');
  assert.deepEqual(w.p.startPair(box.id), { ok: false, error: 'pairing_off' });
  assert.deepEqual(w.p.startPair('0123456789ab'), { ok: false, error: 'not_found' });
  await tick(30);
  assert.equal(tv.connections, 0);
  assert.equal(w.state.has('appletv.lastTry'), false);
  await tv.stop();
});

test('a box that left the network between the list and the tap fails as "not found", and one that says no address as "no answer"', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  await w.p.look();
  const id = boxNamed(w, 'Den Apple TV').id;
  // The list is a minute old by the time of the tap, so Core looks again, and now the box says no address.
  w.clock.t += 61_000;
  w.net = [den(tv, { nowhere: true })];
  w.p.startPair(id);
  await until('the end', () => !w.p.list().pairing);
  assert.equal(boxNamed(w, 'Den Apple TV').last?.error, 'box_no_answer');
  assert.equal(tv.connections, 0);
  await tv.stop();
});

// --- a restart in the middle ----------------------------------------------------------------------------------------
test('a restart of Core while the code waits ends the pairing cleanly: the connection is gone, the page is told to start again, State now says so', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const { id, try: token } = await toCode(w, 'Den Apple TV');
  assert.equal(tv.open, 1);
  // Core stops (its connections close with it) and a new Core starts over the same stores.
  w.p.stop();
  await closed(tv);
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  await again.p.look();
  assert.equal(again.p.list().pairing, null);
  assert.equal(boxNamed(again, 'Den Apple TV').id, id, 'the box is the same box after a restart');
  assert.equal(boxNamed(again, 'Den Apple TV').pairing, null);
  // The page still holds its try: the code it sends finds nothing, which is what it shows as "start again".
  assert.deepEqual(again.p.sendCode(id, token, '7391'), { ok: false, error: 'gone' });
  assert.equal(tv.codesShown, 1, 'the new Core put no code on the TV by itself');
  const line = stateNow({ now: again.clock.t, get: <T>(k: string) => (again.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: again.p.summary() }).find((l) => l.machine === 'Apple TVs')!;
  assert.equal(line.state, 'found 1 (last look 0 min ago) · paired 0 · no pairing in progress · the last pairing was cut off by a restart of Core');
  assert.deepEqual(line.broken, []);
  assert.ok(again.p.said([]).rest.includes(`The last pairing try (started 2026-11-16 10:00 UTC): cut off by a restart of Core`));
  await tv.stop();
});

// --- what is kept, and Forget -----------------------------------------------------------------------------------------
test('pairing again replaces the keys only when the new ones are whole: a failed second try leaves the first pairing as it was', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const keys = w.secrets.get('appleTvPairings');
  const since = records(w)[0].pairedAt;
  w.clock.t += 5000;
  const second = w.p.startPair(id);
  assert.ok(second.ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(id, undefined, '0000');
  await until('the end', () => !w.p.list().pairing);
  assert.equal(w.secrets.get('appleTvPairings'), keys);
  assert.equal(records(w)[0].pairedAt, since);
  assert.equal(boxNamed(w, 'Den Apple TV').paired, true);
  // A third try with the right code: one record still, new keys, a new date.
  const third = w.p.startPair(id);
  assert.ok(third.ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(id, undefined, '7391');
  await until('the new pairing', () => records(w)[0]?.pairedAt === w.clock.t);
  assert.equal(records(w).length, 1);
  assert.notEqual(w.secrets.get('appleTvPairings'), keys);
  assert.equal(Object.keys(JSON.parse(w.secrets.get('appleTvPairings')!)).length, 1);
  await until('the check', () => !!records(w)[0].check);
  await closed(tv);
  await tv.stop();
});

test('Forget removes the keys and the record, and closes a pairing going on for that box', async () => {
  const tv = await standIn();
  const other = await standIn();
  const w = world([den(tv), study(other)]);
  const id = await pairDen(w, tv);
  const { id: second } = await toCode(w, 'Study Apple TV');
  assert.deepEqual(w.p.forget(second), { ok: true });
  assert.equal(w.p.list().pairing, null);
  await closed(other);
  assert.equal(records(w).length, 1, 'forgetting one box touches no other');
  assert.deepEqual(w.p.forget(id), { ok: true });
  assert.equal(w.secrets.has('appleTvPairings'), false);
  assert.deepEqual(records(w), []);
  assert.equal(boxNamed(w, 'Den Apple TV').paired, false);
  // The marks' secret stays: the same box must keep its name inside Core.
  assert.ok(w.secrets.has('appleTvSalt'));
  await tv.stop();
  await other.stop();
});

test('a paired box is known again after a restart, at a new address and port, under a new name, and by one mark when the other is gone', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const pin = tv.script.pin;
  await tv.stop();
  // The same box (the same keys, the same paired clients) comes back on another port.
  const moved = new StandInAppleTv({ pin });
  Object.assign(moved, { seed: tv.seed, paired: tv.paired, id: tv.id });
  await moved.start();
  assert.notEqual(moved.port, tv.port);
  const again = world([den(moved, { name: 'Den', host: 'Den', deviceid: undefined })], { state: w.state, secrets: w.secrets });
  await again.p.look();
  const box = boxNamed(again, 'Den');
  assert.deepEqual([box.id, box.paired], [id, true]);
  assert.equal(again.p.list().boxes.length, 1, 'one box, not a paired one and a new one');
  assert.equal(await again.p.check(id), 'good');
  // The new host name was learnt as one more mark: now it alone finds the box.
  again.net = [den(moved, { name: 'Den', host: 'Den', deviceid: undefined, psi: undefined })];
  again.clock.t += 61_000;
  await again.p.look();
  assert.deepEqual([boxNamed(again, 'Den').id, boxNamed(again, 'Den').paired], [id, true]);
  // Nothing of the box is in the record but marks, a model and dates.
  const text = JSON.stringify([...again.state]);
  for (const never of [DEN_PSI, DEN_DEVICE, 'Den-Apple-TV', 'Den Apple TV', HOME_TEXT]) assert.ok(!text.toLowerCase().includes(never.toLowerCase()), `the state store holds "${never}"`);
  await closed(moved);
  await moved.stop();
});

// --- the check that the keys still work ---------------------------------------------------------------------------------
test('nothing connects to a box by itself: not a timer, not a start of Core, not a look, not opening Settings, however long ago the last check was', async () => {
  const tv = await standIn();
  const w = world([den(tv), study(tv)]);
  const id = await pairDen(w, tv);
  const before = tv.connections;
  // Weeks pass; Core restarts over the same stores; Settings is opened (a look, the list), State now and the report are read.
  for (let day = 0; day < 3; day++) {
    w.clock.t += 20 * DAY_MS;
    const again = world([den(tv), study(tv)], { state: w.state, secrets: w.secrets });
    again.clock.t = w.clock.t;
    await again.p.look();
    again.p.list();
    again.p.summary();
    again.p.said([]).rest;
    await tick(60);
    assert.equal(boxNamed(again, 'Den Apple TV').paired, true);
  }
  assert.equal(tv.connections, before, 'something connected to a box with no tap');
  // The source says the same: nothing in Core starts a check but the pairing's own end and the route of the owner's tap,
  // and nothing that concerns the Apple TVs runs on a timer.
  const fs = await import('node:fs');
  const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  const pairing = src('tv/appletv/pairing.ts');
  assert.equal(pairing.split('this.check(').length - 1, 2, 'a check is started from two places: after a pairing, and the tap');
  assert.ok(!/setInterval/.test(pairing));
  for (const f of ['server.ts', 'index.ts', 'system/diagnostics.ts', 'system/statenow.ts', 'tv/appletv/report.ts', 'tv/appletv/mdns.ts']) assert.ok(!/\b(startCheck|startAsk|askBox|checkDue|startPair|pairVerify|pairSetupAsk)\(/.test(src(f)), `${f} starts something on an Apple TV`);
  const server = src('server.ts');
  const block = server.slice(server.indexOf('// Apple TVs (tv/appletv/pairing.ts)'), server.indexOf("appRoutes, { secrets"));
  assert.ok(block.length > 200 && !/setInterval|setTimeout|\.check\(|\.look\(/.test(block), 'the server starts nothing for the Apple TVs but their routes');
  assert.deepEqual(['server.ts', 'index.ts', 'routes/appletv.ts', 'system/diagnostics.ts'].filter((f) => /\.startCheck\(/.test(src(f))), ['routes/appletv.ts']);
  // The same for asking a box: started by its route alone, and the route by nothing but the owner's tap.
  assert.deepEqual(['server.ts', 'index.ts', 'routes/appletv.ts', 'system/diagnostics.ts', 'tv/remote.ts', 'tv/play.ts', 'tv/watcher.ts'].filter((f) => /\.startAsk\(/.test(src(f))), ['routes/appletv.ts']);
  // The orders the same: only their route starts one, nothing else in Core (Home, the mini player, "Turn off the TV", a timer).
  assert.deepEqual(['server.ts', 'index.ts', 'routes/appletv.ts', 'routes/tv.ts', 'system/diagnostics.ts', 'tv/remote.ts', 'tv/play.ts', 'tv/watcher.ts', 'tv/relay.ts'].filter((f) => /\.startOrder\(|actBox\(/.test(src(f))), ['routes/appletv.ts']);
  assert.equal(pairing.split('actBox(').length - 1, 1);
  assert.equal(pairing.split('this.runAsk(').length - 1, 1);
  assert.equal(pairing.split('askBox(').length - 1, 1);
  assert.equal(await w.p.check(id), 'good');
  await closed(tv);
  await tv.stop();
});

test('"Check the connection" is the owner\'s tap: it answers at once, the list says it is running and then how it went; a sleeping box is "not reachable", never unpaired', async () => {
  const tv = await standIn({ slowMs: 80 });
  const w = world([den(tv), study(tv)]);
  const id = await pairDen(w, tv);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const before = tv.connections;
  w.clock.t += 5 * DAY_MS;
  const t0 = Date.now();
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/check` });
  assert.ok(Date.now() - t0 < 70, 'the request waited for the box');
  assert.deepEqual(r.json(), { ok: true });
  assert.equal(boxNamed(w, 'Den Apple TV').checking, true);
  await until('the check to end', () => !boxNamed(w, 'Den Apple TV').checking);
  assert.equal(tv.connections, before + 1);
  assert.deepEqual(boxNamed(w, 'Den Apple TV').check, { at: w.clock.t, result: 'good' });
  // Not for a box that is not paired, and not while a pairing goes on.
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${boxNamed(w, 'Study Apple TV').id}/check` })).statusCode, 409);
  w.p.startPair(boxNamed(w, 'Study Apple TV').id);
  assert.deepEqual((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/check` })).json(), { ok: false, error: 'busy' });
  w.p.cancel(boxNamed(w, 'Study Apple TV').id);
  // The box asleep: it does not answer the look.
  const good = w.clock.t;
  w.clock.t += DAY_MS;
  w.net = [study(tv)];
  assert.equal(await w.p.check(id), 'no_answer');
  const rec = records(w)[0];
  assert.deepEqual(rec.check, { at: w.clock.t, result: 'no_answer', goodAt: good });
  const listed = w.p.list().boxes.find((b) => b.id === id)!;
  assert.deepEqual([listed.paired, listed.found, listed.name, listed.check?.result], [true, false, null, 'no_answer']);
  assert.ok(w.secrets.has('appleTvPairings'));
  // Awake again, but not answering the connection.
  w.clock.t += DAY_MS;
  w.net = [den(tv)];
  tv.script.closeAt = 'connect';
  assert.equal(await w.p.check(id), 'no_answer');
  tv.script.closeAt = undefined;
  assert.equal(tv.codesShown, 1, 'no check, however it went, put a code on a TV');
  assert.ok(!tv.heard.slice(3).some((h) => h.startsWith('M')), 'after the pairing only pair-verify was spoken');
  await app.close();
  w.p.stop();
  await closed(tv);
  await tv.stop();
});

test('keys the box refuses are said as "pair again" only when refused twice, and are never removed by themselves', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const keys = w.secrets.get('appleTvPairings');
  // Refused once, accepted when asked again a minute later: good.
  tv.script.forgot = true;
  let pauses = 0;
  w.inner.pause = async (ms) => {
    assert.equal(ms, 60_000);
    pauses++;
    tv.script.forgot = false;
  };
  assert.equal(await w.p.check(id), 'good');
  assert.equal(pauses, 1);
  // Refused twice: written down, shown, and everything stays.
  tv.script.forgot = true;
  w.inner.pause = async () => {};
  assert.equal(await w.p.check(id), 'refused');
  assert.equal(boxNamed(w, 'Den Apple TV').check?.result, 'refused');
  assert.equal(boxNamed(w, 'Den Apple TV').paired, true);
  assert.equal(w.secrets.get('appleTvPairings'), keys);
  // Another box answering in its place (a reset one has a new key) reads the same to the owner.
  tv.script.forgot = false;
  tv.script.impostor = true;
  assert.equal(await w.p.check(id), 'not_this_box');
  assert.equal(boxNamed(w, 'Den Apple TV').check?.result, 'refused');
  assert.equal(records(w)[0].check?.result, 'not_this_box');
  assert.equal(w.secrets.get('appleTvPairings'), keys);
  const line = stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }).find((l) => l.machine === 'Apple TVs')!;
  assert.match(line.state, /paired 1 · no pairing in progress · 1 paired box\(es\) no longer accept the pairing \(the owner pairs again\) · last check \(made only on the owner's tap\): another box answered 0 min ago$/);
  assert.deepEqual(line.broken, [], 'a refusal wants the owner; it is not a broken invariant');
  // Two checks asked for at once are one check.
  tv.script.impostor = false;
  const n = tv.connections;
  assert.deepEqual(await Promise.all([w.p.check(id), w.p.check(id)]), ['good', 'good']);
  assert.equal(tv.connections, n + 1);
  assert.equal(await w.p.check('0123456789ab'), 'not_paired');
  await closed(tv);
  await tv.stop();
});

test('a check that ends after the box was forgotten or paired anew writes nothing', async () => {
  const tv = await standIn({ slowMs: 100 });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const running = w.p.check(id);
  await tick(20);
  w.p.forget(id);
  assert.equal(await running, 'good');
  assert.deepEqual(records(w), []);
  await closed(tv);
  await tv.stop();
});

// --- nothing shows on a TV without the owner's tap ---------------------------------------------------------------------
test('only the tap on Pair makes a box show a code: looks, lists, State now and the report never do', async () => {
  const tv = await standIn();
  const w = world([den(tv), study(tv)]);
  for (let i = 0; i < 3; i++) {
    await w.p.look();
    w.p.list();
    w.p.summary();
    w.p.said([]).rest;
    w.clock.t += DAY_MS;
  }
  assert.equal(tv.connections, 0);
  assert.equal(tv.codesShown, 0);
  // The source says the same: the message that asks for a code is sent from one place, reached from one route.
  const fs = await import('node:fs');
  const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  assert.equal(src('tv/appletv/pairing.ts').split('pairSetupAsk(').length - 1, 1);
  assert.equal(src('tv/appletv/pairing.ts').split('this.ask(').length - 1, 1);
  const callers = ['server.ts', 'index.ts', 'routes/appletv.ts', 'system/diagnostics.ts', 'system/statenow.ts', 'tv/appletv/report.ts'].filter((f) => /\.startPair\(/.test(src(f)));
  assert.deepEqual(callers, ['routes/appletv.ts']);
  assert.equal(src('routes/appletv.ts').split('.startPair(').length - 1, 1);
  await tv.stop();
});

// --- State now ----------------------------------------------------------------------------------------------------------
test('State now: a line while a pairing goes on, "!!" for one past its limit, and for a record and its keys that do not match', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const now = () => stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }).find((l) => l.machine === 'Apple TVs');
  assert.equal(now(), undefined, 'nothing known: no line');
  const { id } = await toCode(w, 'Den Apple TV');
  assert.equal(now()!.state, 'found 1 (last look 0 min ago) · paired 0 · a pairing in progress: waiting for the code to be typed');
  assert.equal(now()!.since, new Date(w.clock.t).toISOString());
  assert.deepEqual(now()!.broken, []);
  // The clock runs past the code's three minutes and one more, and (as if its timer were lost) nothing ended it.
  w.clock.t += 4 * 60_000 + 1000;
  assert.deepEqual(now()!.broken, ['a pairing has been "waiting for the code to be typed" for 4 minutes, past its limit: nothing is ending it']);
  w.clock.t -= 4 * 60_000 + 1000;
  w.p.sendCode(id, undefined, '7391');
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired);
  await until('checked', () => !!records(w)[0].check);
  assert.equal(now()!.state, "found 1 (last look 0 min ago) · paired 1 · no pairing in progress · last check (made only on the owner's tap): good 0 min ago");
  assert.deepEqual(now()!.broken, []);
  // Keys lost (a database put back from before the pairing): the record cannot be used.
  w.secrets.delete('appleTvPairings');
  assert.deepEqual(now()!.broken, ['1 paired box(es) on record without keys in the secrets store: the record cannot be used (Forget, or pair again)']);
  // Keys for one box and a record for another: the same number of each, and both are said (compared by which, not how many).
  w.secrets.set('appleTvPairings', JSON.stringify({ '0123456789ab': { clientId: 'x', seed: 'x', boxId: 'x', boxKey: 'x' } }));
  assert.deepEqual(now()!.broken, ['1 paired box(es) on record without keys in the secrets store: the record cannot be used (Forget, or pair again)', 'keys for 1 box(es) with no record beside them: they are never used']);
  w.secrets.delete('appleTvPairings');
  // A check from long ago is said as it is, and is no fault: checks are made only on the owner's tap.
  w.clock.t += 40 * DAY_MS;
  assert.match(now()!.state, /last check \(made only on the owner's tap\): good 40 days ago$/);
  assert.equal(now()!.broken!.some((b) => /check/.test(b)), false);
  assert.equal(boxNamed(w, 'Den Apple TV').paired, false);
  const asFound = { marks: records(w)[0].marks, hostMark: null };
  assert.match(w.p.said([asFound]).of(asFound), /^paired here: the record is here but its keys are not, since /);
  await closed(tv);
  await tv.stop();
});

// --- privacy ------------------------------------------------------------------------------------------------------------
test('no key, code, address, port, name of a host or identifier of a box is in any answer of the API, log line, State now, the report or the state store', async () => {
  const tv = await standIn({ pin: '7391' });
  const w = world([den(tv), study(tv)]);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const emitted: string[] = [];
  const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
    const r = await app.inject({ method, url, ...(body ? { payload: body } : {}) });
    emitted.push(r.body);
    return { status: r.statusCode, body: r.json() as Record<string, unknown> & { boxes?: { id: string; name: string }[]; pairing?: { state: string } | null } };
  };
  assert.deepEqual((await call('POST', '/api/appletvs/look')).body, { looking: true });
  await until('the look', () => w.p.list().look === 'ok');
  const list = await call('GET', '/api/appletvs');
  const id = list.body.boxes!.find((b) => b.name === 'Den Apple TV')!.id;
  // Ids that are not marks are refused before anything is looked up.
  assert.equal((await call('POST', '/api/appletvs/..%2f..%2fetc/pair')).status, 400);
  assert.equal((await call('POST', '/api/appletvs/0123456789ab/pair')).status, 409);
  // A wrong code first, then the whole way.
  const first = await call('POST', `/api/appletvs/${id}/pair`);
  assert.equal(first.status, 200);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  assert.equal((await call('POST', `/api/appletvs/${id}/code`, { code: 'abcd', try: first.body.try })).status, 400);
  assert.equal((await call('POST', `/api/appletvs/${id}/code`, { code: '5820', try: first.body.try })).status, 200);
  await until('the failure', () => !w.p.list().pairing);
  await call('GET', '/api/appletvs');
  assert.equal((await call('POST', `/api/appletvs/${id}/code`, { code: '7391', try: first.body.try })).status, 409);
  const second = await call('POST', `/api/appletvs/${id}/pair`);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  await call('GET', '/api/appletvs');
  await call('POST', `/api/appletvs/${id}/code`, { code: '7391', try: second.body.try });
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired);
  await until('checked', () => !!records(w)[0].check);
  await call('GET', '/api/appletvs');
  // A cancelled try on the other box, and a refused check on this one.
  const other = list.body.boxes!.find((b) => b.name === 'Study Apple TV')!.id;
  await call('POST', `/api/appletvs/${other}/pair`);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  await call('POST', `/api/appletvs/${other}/cancel`);
  tv.script.forgot = true;
  await w.p.check(id);
  await call('GET', '/api/appletvs');
  // State now and the report's section (its look, with the pairing's words), and the log.
  emitted.push(formatStateNow(stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() })));
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => ({ ports: 1, packets: w.net.map(answerOf) });
  look.mark = (w.p as unknown as { d: { look: { mark: AppleTvLook['mark'] } } }).d.look.mark;
  const section = appleTvLines(await look.look(), null, (found) => w.p.said(found)).join('\n');
  emitted.push(section, ...w.logs);
  // The report says what is needed to mend a pairing from one report...
  for (const want of ['paired here: yes, since 2026-11-16 10:00 UTC · last check: the box no longer accepts the keys (pair again), 2026-11-16 10:00 UTC (last good: 2026-11-16 10:00 UTC)', 'paired here: no', 'The last pairing try (started 2026-11-16 10:00 UTC): ended: cancelled', "The last check of a paired box's keys (2026-11-16 10:00 UTC; a check is made only on the owner's tap): the box no longer accepts the keys (pair again)", '     answer to verify M3: the box said no, kind 2', '     asked once more'])
    assert.ok(section.includes(want), `the report says "${want}":\n${section}`);
  // What must never be anywhere: the keys, the code, where the box is, what names it.
  const all = emitted.join('\n');
  const keys = JSON.parse(w.secrets.get('appleTvPairings')!) as Record<string, Record<string, string>>;
  const secret = [...Object.values(keys[id]), w.secrets.get('appleTvSalt')!, tv.seed.toString('hex'), tv.id.toString(), tv.id.toString('hex')];
  // The two codes and the port are short numbers: looked for standing alone (a random mark may hold their digits), and
  // the codes also as the bytes of their text.
  const alone = ['7391', '5820', String(tv.port)];
  const never = [...secret, Buffer.from('7391').toString('hex'), Buffer.from('5820').toString('hex'), HOME_TEXT, DEN_PSI, DEN_DEVICE, STUDY_PSI, 'Den-Apple-TV', 'Study-Apple-TV', '45efecc5211c', '1A:2B:3C:4D:5E:6F'];
  for (const n of never) assert.ok(!all.toLowerCase().includes(n.toLowerCase()), `"${n}" was emitted:\n${all.slice(Math.max(0, all.toLowerCase().indexOf(n.toLowerCase()) - 200), all.toLowerCase().indexOf(n.toLowerCase()) + 100)}`);
  for (const n of alone) assert.ok(!new RegExp(`(?<![0-9a-f])${n}(?![0-9a-f])`, 'i').test(all), `"${n}" was emitted`);
  // The state store (it is not the place of secrets, and is printed in parts by the report): none of it either.
  const stored = JSON.stringify([...w.state]);
  for (const n of [...never, 'Den Apple TV', 'Study Apple TV']) assert.ok(!stored.toLowerCase().includes(n.toLowerCase()), `the state store holds "${n}"`);
  for (const n of alone) assert.ok(!new RegExp(`(?<![0-9a-f])${n}(?![0-9a-f])`, 'i').test(stored), `the state store holds "${n}"`);
  // The box's own name is shown where the owner manages it, and in the report as the TVs' names are; not in the log or State now.
  assert.ok(emitted[1].includes('Den Apple TV') && section.includes('"Den Apple TV"'));
  assert.ok(![...w.logs, emitted[emitted.length - w.logs.length - 2]].join('\n').includes('Den Apple TV'));
  // A mark (the id the page uses) is in the API's answers only.
  assert.ok(![section, ...w.logs, formatStateNow(stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }))].join('\n').includes(id));
  await app.close();
  await closed(tv);
  await tv.stop();
});

test('a trace line that somebody filled with a key-like value is not printed by the report, and is said as left out', () => {
  const w = world([]);
  w.state.set('appletv.lastTry', { at: w.clock.t, end: 'wrong_code<script>', steps: ['setup M1 sent', 'a key 0123456789abcdef0123456789abcdef', 'line\nbreak', 42, 'x'.repeat(300)] });
  w.state.set('appletv.lastCheck', { at: w.clock.t, result: 'made up', steps: 'no list' });
  const rest = w.p.said([]).rest;
  // A line that is not printed is said as left out, with its length: nothing vanishes from a trace without a word.
  assert.deepEqual(rest, ['The last pairing try (started 2026-11-16 10:00 UTC): ended: not known', '     setup M1 sent', '     (a line not printed: 38 letters)', '     (a line not printed: 10 letters)', '     (a line not printed: not text)', '     (a line not printed: 300 letters)', "The last check of a paired box's keys (2026-11-16 10:00 UTC; a check is made only on the owner's tap): not known"]);
});

test('the 100-second cut of a request away from home cannot matter: every request of the pairing answers before the box is even reached', async () => {
  const tv = await standIn({ slowMs: 400 });
  const w = world([den(tv)]);
  w.inner.limits.stepMs = 3000;
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const timed = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const t0 = Date.now();
    const r = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    assert.ok(Date.now() - t0 < 200, `${url} answered in ${Date.now() - t0} ms`);
    return r.json() as { boxes: { id: string }[] };
  };
  await timed('POST', '/api/appletvs/look');
  await until('the look', () => w.p.list().look === 'ok');
  const id = (await timed('GET', '/api/appletvs')).boxes[0].id;
  await timed('POST', `/api/appletvs/${id}/pair`);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  await timed('POST', `/api/appletvs/${id}/code`, { code: '7391' });
  await timed('GET', '/api/appletvs');
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired, 15_000);
  await until('checked', () => !!records(w)[0].check, 15_000);
  await app.close();
  await closed(tv);
  await tv.stop();
});

// --- one record, one box --------------------------------------------------------------------------------------------------
const keysOf = (w: World) => JSON.parse(w.secrets.get('appleTvPairings') ?? '{}') as Record<string, { boxId: string; boxKey: string }>;
for (const order of ['the renamed box answers first', 'the new box answers first'])
  test(`a new Apple TV that takes the name a paired one had is its own unpaired row, and the paired one keeps its record under its new name (${order})`, async () => {
    const tvA = await standIn();
    const tvB = await standIn();
    const w = world([den(tvA)]);
    const idA = await pairDen(w, tvA);
    const before = keysOf(w)[idA];
    // The paired box is renamed "Bedroom"; a new box is given the old name and so the old host name.
    const renamed = den(tvA, { name: 'Bedroom', host: 'Bedroom' });
    const taker: NetBox = { name: 'Den Apple TV', host: 'Den-Apple-TV', port: tvB.port, psi: STUDY_PSI };
    w.net = order.startsWith('the renamed') ? [renamed, taker] : [taker, renamed];
    w.clock.t += 120_000;
    await w.p.look();
    const rows = w.p.list().boxes.map((b) => [b.name, b.id === idA, b.paired]).sort();
    assert.deepEqual(rows, [['Bedroom', true, true], ['Den Apple TV', false, false]]);
    // The check goes to the box that was paired, and learns its new host name in place of the old.
    assert.equal(await w.p.check(idA), 'good');
    assert.equal(tvB.connections, 0);
    assert.equal(records(w)[0].marks.length, 2, 'the marks of its own identifiers, and no host name among them');
    // Pairing the new box makes a second record; the first one's keys are untouched.
    const idB = boxNamed(w, 'Den Apple TV').id;
    assert.ok(w.p.startPair(idB).ok);
    await until('the code', () => w.p.list().pairing?.state === 'code');
    w.p.sendCode(idB, undefined, '7391');
    await until('two paired', () => records(w).length === 2 && !!records(w).find((r) => r.id === idB)?.check);
    assert.deepEqual(keysOf(w)[idA], before);
    assert.equal(Object.keys(keysOf(w)).length, 2);
    assert.deepEqual(w.p.list().boxes.map((b) => [b.name, b.paired]).sort(), [['Bedroom', true], ['Den Apple TV', true]]);
    w.p.stop();
    await tvA.stop();
    await tvB.stop();
  });

test('a box paired when only its host name was known: another box under that name is checked, found not to be it, and "Pair again" files it apart, leaving the old keys', async () => {
  const tvA = await standIn();
  const tvB = await standIn();
  const w = world([{ name: 'Den Apple TV', host: 'Den-Apple-TV', port: tvA.port }]);
  const idA = await pairDen(w, tvA);
  const before = keysOf(w)[idA];
  assert.deepEqual([records(w)[0].marks.length, typeof records(w)[0].host], [0, 'string']);
  // The paired box is off; another, never paired, answers under its name (and says an identifier).
  w.net = [{ name: 'Den Apple TV', host: 'Den-Apple-TV', port: tvB.port, psi: STUDY_PSI }];
  w.clock.t += 120_000;
  await w.p.look();
  // Nobody can tell yet: it is shown as the paired box, and the check says it is not.
  assert.deepEqual(w.p.list().boxes.map((b) => [b.id === idA, b.paired]), [[true, true]]);
  assert.equal(await w.p.check(idA), 'not_this_box');
  assert.equal(records(w)[0].marks.length, 0, 'nothing is learnt from a box that was not proven to be the paired one');
  // The owner taps "Pair again", as the page says.
  const r = w.p.startPair(idA);
  assert.ok(r.ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(idA, undefined, '7391');
  await until('the end', () => !w.p.list().pairing);
  await until('the new record checked', () => records(w).some((x) => x.id !== idA && !!x.check));
  assert.deepEqual(keysOf(w)[idA], before, 'the old box\'s keys were written over');
  assert.equal(records(w).length, 2);
  assert.equal(Object.keys(keysOf(w)).length, 2);
  assert.ok(lastTry(w).steps.includes('the box that showed the code is not the one this row was paired with: filed as a box of its own'));
  // The page that paired sees "paired" for its try; the list has the new box paired and the old one as silent.
  assert.equal(w.p.list().boxes.find((b) => b.id === idA)?.last?.end, 'paired');
  assert.deepEqual(w.p.list().boxes.map((b) => [b.name, b.paired, b.found]).sort(), [['Den Apple TV', true, true], [null, true, false]].sort());
  // The same box pairing again (it says the identifier the old keys were made with) replaces its own keys in place.
  const idB = boxNamed(w, 'Den Apple TV').id;
  w.clock.t += 5000;
  assert.ok(w.p.startPair(idB).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(idB, undefined, '7391');
  await until('paired anew', () => records(w).find((x) => x.id === idB)?.pairedAt === w.clock.t);
  assert.equal(records(w).length, 2);
  await until('checked', () => !!records(w).find((x) => x.id === idB)?.check);
  await closed(tvB);
  await tvA.stop();
  await tvB.stop();
});

test('which box is which record: an identifier decides before a name, a name only when one side says no identifier, and never two boxes for one record', () => {
  const rec = (id: string, marks: string[], host: string | null, pairedAt = 1): AppleTvRecord => ({ id, marks, host, model: null, pairedAt });
  const box = (marks: string[], hostMark: string | null) => ({ marks, hostMark });
  const ids = (boxes: { marks: string[]; hostMark: string | null }[], records: AppleTvRecord[]) => matchBoxes(boxes, records).rows.map((r) => [r.id, r.rec?.id ?? null]);
  // By identifier, whatever the names and the order.
  assert.deepEqual(ids([box(['b'], 'h1'), box(['a'], 'h2')], [rec('r', ['a'], 'h1')]), [['b', null], ['r', 'r']]);
  // Both say identifiers and share none: two boxes, though the name is the same.
  assert.deepEqual(ids([box(['b'], 'h1')], [rec('r', ['a'], 'h1')]), [['b', null]]);
  // By name when the record or the box says no identifier.
  assert.deepEqual(ids([box(['b'], 'h1')], [rec('r', [], 'h1')]), [['r', 'r']]);
  assert.deepEqual(ids([box([], 'h1')], [rec('r', ['a'], 'h1')]), [['r', 'r']]);
  // Two boxes that could both be the record: one gets it, the other is its own row.
  assert.deepEqual(ids([box(['a'], 'h1'), box(['a'], 'h2')], [rec('r', ['a'], null)]), [['r', 'r'], ['a', null]]);
  // Two records that could both be the box: the newer pairing gets it.
  assert.deepEqual(ids([box(['a'], 'h1')], [rec('old', ['a'], null, 1), rec('new', ['a'], null, 2)]), [['new', 'new']]);
  // An unpaired box whose own mark is already the name of a record gets another name, the same every time.
  const twice = [ids([box(['a'], 'h1'), box([], 'r')], [rec('r', ['a'], 'x')]), ids([box(['a'], 'h1'), box([], 'r')], [rec('r', ['a'], 'x')])];
  assert.deepEqual(twice[0], twice[1]);
  assert.equal(twice[0][0][0], 'r');
  assert.match(twice[0][1][0] as string, /^[0-9a-f]{12}$/);
  assert.notEqual(twice[0][1][0], 'r');
  // A box that says nothing of itself has no row.
  assert.deepEqual(ids([box([], null)], []), []);
});

// --- the lows of the independent check ------------------------------------------------------------------------------------
test('Forget when a store cannot be written says so in a fixed word, never with the store\'s own message; the next Forget finishes what was left', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  // The keys go, then the state store breaks before the record is removed.
  const d = (w.p as unknown as { d: { state: { set: (k: string, v: unknown) => void } } }).d;
  const set = d.state.set;
  d.state.set = () => {
    throw new Error('STOREBOOM: database or disk is full');
  };
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/forget` });
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { ok: false, error: 'store_failed' });
  assert.ok(!r.body.includes('STOREBOOM') && !w.logs.join('\n').includes('STOREBOOM'));
  assert.equal(w.secrets.has('appleTvPairings'), false);
  assert.equal(records(w).length, 1, 'half done: the record is still there');
  assert.equal(boxNamed(w, 'Den Apple TV').paired, false, 'a record without keys is not shown as paired');
  d.state.set = set;
  assert.deepEqual((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/forget` })).json(), { ok: true });
  assert.deepEqual(records(w), []);
  await app.close();
  await tv.stop();
});

test("a new pairing's own check never joins a check of the keys it replaced", async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  // A check of the old keys: refused once, now waiting its minute before asking again.
  let release!: () => void;
  tv.script.forgot = true;
  w.inner.pause = () => new Promise<void>((r) => (release = r));
  const old = w.p.check(id);
  await until('the wait of the old check', () => !!release);
  tv.script.forgot = false;
  // The clock does not move: the two pairings bear the same time, and are two pairings all the same.
  const r = w.p.startPair(id);
  assert.ok(r.ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  const verifies = tv.heard.filter((h) => h === 'V3').length;
  w.p.sendCode(id, undefined, '7391');
  await until('the new pairing checked, while the old check still waits', () => !w.p.list().pairing && records(w)[0]?.check?.result === 'good');
  assert.equal(tv.heard.filter((h) => h === 'V3').length, verifies + 1, 'the new keys were proven on a connection of their own');
  release();
  await old;
  assert.equal(records(w)[0].check?.result, 'good');
  await closed(tv);
  await tv.stop();
});

test('the whole asking has a limit of its own: a box slow at every step is given up after it, though no single step ran out', async () => {
  const tv = await standIn({ slowMs: 400 });
  const w = world([den(tv)]);
  w.inner.limits.askMs = 150;
  w.inner.limits.stepMs = 5000;
  await w.p.look();
  const id = boxNamed(w, 'Den Apple TV').id;
  const t0 = Date.now();
  assert.ok(w.p.startPair(id).ok);
  await until('the end', () => !w.p.list().pairing);
  assert.ok(Date.now() - t0 < 380, `ended after ${Date.now() - t0} ms`);
  assert.equal(boxNamed(w, 'Den Apple TV').last?.error, 'box_no_answer');
  assert.deepEqual(lastTry(w).steps, ['connected', 'setup M1 sent', 'ended: box_no_answer']);
  await closed(tv);
  await tick(450);
  assert.equal(w.p.list().pairing, null, 'the late answer started nothing');
  await tv.stop();
});

test("the log line of a request names the route, not the page's name of the box", async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  await w.p.look();
  const id = boxNamed(w, 'Den Apple TV').id;
  const { appleTvLogSerializers } = await import('../src/routes/appletv.ts');
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (l: string) => void lines.push(l) } } });
  await app.register(appleTvRoutes, { pairing: w.p, logSerializers: appleTvLogSerializers });
  for (const what of ['pair', 'cancel', 'code', 'check', 'forget']) await app.inject({ method: 'POST', url: `/api/appletvs/${id}/${what}`, payload: {} });
  await app.inject({ method: 'GET', url: '/api/appletvs' });
  await app.close();
  const log = lines.join('');
  assert.ok(log.includes('incoming request') && log.includes('POST /api/appletvs/:id/pair') && log.includes('POST /api/appletvs/:id/forget'), log.slice(0, 600));
  assert.ok(!log.includes(id), 'the mark of the box is in the request log');
  await tv.stop();
});

test("the report's last net for secrets also holds the keys of a paired Apple TV, which lie one level deeper in their stored value", async () => {
  const { secretPieces, redact } = await import('../src/system/diagnostics.ts');
  const pairings = { '3f9a12c07b55': { clientId: 'e3b0c442-98fc-4c14-9afb-f4c8996fb924', seed: 'aa'.repeat(32), boxId: '41'.repeat(18), boxKey: 'bb'.repeat(32) } };
  const pieces = secretPieces(['plain-secret-value-0001', JSON.stringify({ key: 'vpn-server-key-0000000001' }), JSON.stringify(pairings), '{not json', JSON.stringify([['cc'.repeat(16)]])]);
  for (const v of [...Object.values(pairings['3f9a12c07b55']), 'vpn-server-key-0000000001', 'plain-secret-value-0001', 'cc'.repeat(16)]) assert.ok(pieces.includes(v), `"${v.slice(0, 12)}…" is not scrubbed`);
  // Short words inside a stored value are not secrets, and are not scrubbed out of every line of the report.
  assert.ok(!pieces.includes('3f9a12c07b55'));
  const text = redact(`seed ${'aa'.repeat(32)} box ${'bb'.repeat(32)} id ${pairings['3f9a12c07b55'].clientId}`, pieces);
  assert.ok(!text.includes('aa'.repeat(32)) && !text.includes('bb'.repeat(32)) && !text.includes(pairings['3f9a12c07b55'].clientId), text);
  // Deeply nested or huge values end somewhere.
  let deep: unknown = 'dd'.repeat(16);
  for (let i = 0; i < 100; i++) deep = { x: deep };
  assert.ok(Array.isArray(secretPieces([JSON.stringify(deep)])));
});

test('a refused check connects to the box exactly twice (the ask and one re-ask); once when a pairing began in the minute between; and not again after Forget', async () => {
  const tv = await standIn();
  const w = world([den(tv), study(tv)]);
  const id = await pairDen(w, tv);
  tv.script.forgot = true;
  // Refused, and refused again a minute later: two connections, never a third.
  let before = tv.connections;
  assert.equal(await w.p.check(id), 'refused');
  assert.equal(tv.connections - before, 2);
  // A pairing (of another box) begins while the check waits its minute: the box with a code on its TV is left alone.
  let release!: () => void;
  w.inner.pause = () => new Promise<void>((r) => (release = r));
  before = tv.connections;
  const checked = records(w)[0].check;
  const waiting = w.p.check(id);
  await until('the wait', () => !!release);
  assert.equal(tv.connections - before, 1);
  const other = boxNamed(w, 'Study Apple TV').id;
  assert.ok(w.p.startPair(other).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  const during = tv.connections;
  release();
  assert.equal(await waiting, 'unclear');
  await tick(50);
  assert.equal(tv.connections, during, 'the re-ask connected while a pairing was going on');
  assert.equal(w.p.list().pairing?.state, 'code', 'the pairing goes on');
  assert.deepEqual(records(w)[0].check, checked, 'a refusal said once is not written down');
  assert.deepEqual((w.state.get('appletv.lastCheck') as { steps: string[] }).steps.slice(-1), ['refused once; not asked again because a pairing began']);
  w.p.cancel(other);
  // Forgotten while the check waits: no connection after it.
  release = undefined as never;
  before = tv.connections;
  const last = w.p.check(id);
  await until('the wait', () => !!release);
  w.p.forget(id);
  release();
  await last;
  await tick(50);
  assert.equal(tv.connections - before, 1);
  await closed(tv);
  await tv.stop();
});

// --- asking a box: the first use of the paired link -------------------------------------------------------------------------
/** Every message of an asking (slice 2: the remote services' session always). */
const FIVE = ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchUserAccountsEvent', 'FetchAttentionState', '_sessionStop'];
const jobs = (w: World) => Object.keys((w.state.get('appletv.job') ?? {}) as object);
/** The trace of the last asking: the newest of the traces kept per box. */
const lastAsk = (w: World) => Object.values((w.state.get('appletv.asks') ?? {}) as Record<string, { at: number; end: string; says?: string; steps: string[] }>).sort((a, b) => b.at - a.at)[0];
/** How the last asking ended, as State now reads it (kept also when the box of the asking is no longer paired). */
const lastEnd = (w: World) => (w.state.get('appletv.lastAsk') as { at: number; end: string }).end;
const linkLine = (w: World) => stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }).find((l) => l.machine === 'Apple TV link');

test('the tap on "Ask the Apple TV" answers at once; behind a saved job the box is asked its two questions, and the card gets a plain result', async () => {
  const tv = await standIn({ sessionSlowMs: 60 });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  assert.equal(linkLine(w), undefined, 'never used: no line');
  const before = { connections: tv.connections, codes: tv.codesShown };
  const t0 = Date.now();
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/ask` });
  assert.ok(Date.now() - t0 < 50, 'the request waited for the box');
  assert.deepEqual(r.json(), { ok: true });
  // Saved before the box is reached, and said by the list and by State now while it runs.
  assert.deepEqual(jobs(w), [id]);
  assert.equal(tv.connections, before.connections);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').asking, boxNamed(w, 'Den Apple TV').asked], [true, null]);
  assert.equal(linkLine(w)!.state, 'busy with 1 box(es): asking what is on it');
  assert.deepEqual(linkLine(w)!.broken, []);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual(boxNamed(w, 'Den Apple TV').asked, { at: w.clock.t, power: 'awake', woke: false, plex: 'yes', plexAt: null });
  assert.deepEqual(jobs(w), []);
  assert.deepEqual((w.state.get('appletv.asked') as Record<string, unknown>)[id], { at: w.clock.t, power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', appsAt: w.clock.t });
  // One connection, the questions and nothing else, and no code on any TV.
  assert.equal(tv.connections, before.connections + 1);
  assert.equal(tv.codesShown, before.codes);
  assert.deepEqual(tv.asked, FIVE);
  assert.deepEqual([lastAsk(w).end, lastAsk(w).steps[0], lastAsk(w).steps.slice(-1)[0]], ['answered', 'connected', 'closed']);
  assert.ok(lastAsk(w).steps.includes('Plex among them: yes, by its bundle id (com.plexapp.plex)') && lastAsk(w).steps.includes('verify M4: the box accepts our key'));
  assert.equal(linkLine(w)!.state, "idle · the last asking ended: answered, 0 min ago (used only on the owner's tap)");
  assert.deepEqual(w.logs.slice(-2), ['Apple TV pairing: asking a box: started', 'Apple TV pairing: asking a box: answered']);
  await app.close();
  await closed(tv);
  await tv.stop();
});

test('one asking at a time per box: a second tap is refused, and so are a pairing and a check of that box meanwhile; a box that is not paired cannot be asked', async () => {
  const tv = await standIn({ sessionSlowMs: 80 });
  const w = world([den(tv), study(tv)]);
  const id = await pairDen(w, tv);
  const other = boxNamed(w, 'Study Apple TV').id;
  assert.deepEqual(w.p.startAsk(other), { ok: false, error: 'not_paired' });
  assert.deepEqual(w.p.startAsk(id), { ok: true });
  assert.deepEqual(w.p.startAsk(id), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startCheck(id), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startPair(id), { ok: false, error: 'asking_now' });
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(tv.asked.length, 8, 'one asking, not two');
  // While a pairing goes on anywhere in the house, no box is asked.
  assert.ok(w.p.startPair(other).ok);
  assert.deepEqual(w.p.startAsk(id), { ok: false, error: 'busy' });
  w.p.cancel(other);
  assert.deepEqual(w.p.startAsk(id), { ok: true });
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  await closed(tv);
  await tv.stop();
});

test('an asking cut off by a restart of Core is closed as that and never repeated: the new Core connects to nothing', async () => {
  const tv = await standIn({ quietTo: FIVE });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the first question to be out', () => tv.asked.length >= 1);
  assert.deepEqual(jobs(w), [id]);
  // Core stops here (the old run's connection ends with it: closed by hand below), and a new Core starts.
  const connections = tv.connections;
  w.clock.t += 5000;
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  again.clock.t = w.clock.t;
  assert.deepEqual(jobs(again), []);
  assert.deepEqual(lastAsk(again), { at: w.clock.t - 5000, end: 'cut by a restart', says: 'AppleTV14,1', steps: [] });
  await again.p.look();
  again.p.list();
  await tick(100);
  assert.equal(tv.connections, connections, 'the new Core asked again by itself');
  assert.deepEqual([boxNamed(again, 'Den Apple TV').asking, boxNamed(again, 'Den Apple TV').asked], [false, null]);
  assert.equal(linkLine(again)!.state, "idle · the last asking ended: cut by a restart, 0 min ago (used only on the owner's tap)");
  assert.deepEqual(linkLine(again)!.broken, []);
  assert.ok(again.p.said([]).rest.includes("The last asking of a paired box that did not answer this look (AppleTV14,1; 2026-11-16 10:00 UTC; only on the owner's tap): ended: cut by a restart"));
  // The old run ends by its own limit.
  w.inner.limits.askWholeMs = 1;
  tv.hangUp();
  await until('the old asking to end', () => !w.p.list().boxes[0].asking);
  await tv.stop();
});

test('a box that answers nothing: the whole asking ends at its limit with the connection closed, and is said as "nothing answered"', async () => {
  const tv = await standIn({ quietTo: FIVE });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.inner.limits.askStepMs = 100;
  w.inner.limits.askWholeMs = 350;
  // The clock of the machine runs with the real one here, so its limits count.
  const start = Date.now() - w.clock.t;
  (w.p as unknown as { now: () => number }).now = () => Date.now() - start;
  const t0 = Date.now();
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.ok(Date.now() - t0 < 900, `ended after ${Date.now() - t0} ms`);
  // Nothing was answered: said as that, and nothing is kept of an asking in which the box said nothing.
  assert.deepEqual([boxNamed(w, 'Den Apple TV').asked, boxNamed(w, 'Den Apple TV').askFailed], [null, 'nothing_answered']);
  assert.equal(lastAsk(w).end, 'nothing answered');
  assert.match(linkLine(w)!.state, /^idle · the last asking ended: nothing answered, /);
  assert.ok(lastAsk(w).steps.some((l) => /^_systemInfo: no answer in \d+ ms$/.test(l)));
  assert.ok(lastAsk(w).steps.some((l) => l.endsWith('not asked (the time of the whole asking was over)') || l === 'the time of the whole asking was over: the connection was closed'), lastAsk(w).steps.join(' / '));
  assert.deepEqual(jobs(w), []);
  await closed(tv);
  await tv.stop();
});

test('an asking that cannot begin says why in fixed words and changes nothing: a box that left the network, one that does not connect, one that refuses our keys', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const kept = { keys: w.secrets.get('appleTvPairings'), check: records(w)[0].check };
  const failed = async () => {
    assert.deepEqual(w.p.startAsk(id), { ok: true });
    await until('the asking to end', () => !w.p.list().boxes.find((b) => b.id === id)!.asking);
    return [w.p.list().boxes.find((b) => b.id === id)!.askFailed, lastAsk(w).end];
  };
  // A look that learnt nothing forgets nobody, so the box is still asked where it was last seen; one that says no
  // address cannot be reached.
  w.clock.t += 61_000;
  w.net = [den(tv, { nowhere: true })];
  assert.deepEqual(await failed(), ['box_no_answer', 'box_no_answer']);
  w.clock.t += 61_000;
  w.net = [den(tv)];
  tv.script.closeAt = 'connect';
  assert.deepEqual(await failed(), ['box_no_answer', 'box_no_answer']);
  tv.script.closeAt = undefined;
  tv.script.forgot = true;
  assert.deepEqual(await failed(), ['refused', 'the keys were refused']);
  assert.deepEqual(tv.asked, [], 'nothing is asked of a box that did not accept our keys');
  // Asking is not checking: the record's last check and the keys are as they were, and nothing was asked twice.
  assert.equal(w.secrets.get('appleTvPairings'), kept.keys);
  assert.deepEqual(records(w)[0].check, kept.check);
  assert.equal(boxNamed(w, 'Den Apple TV').asked, null);
  // The failure is shown for ten minutes, and a good asking clears it.
  tv.script.forgot = false;
  assert.deepEqual(w.p.startAsk(id), { ok: true });
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(boxNamed(w, 'Den Apple TV').askFailed, undefined);
  assert.equal(boxNamed(w, 'Den Apple TV').asked?.plex, 'yes');
  // After a restart, a box that is not among the answers of the look was never seen by this Core: not found.
  const again = world([study(tv)], { state: w.state, secrets: w.secrets });
  again.p.startAsk(id);
  await until('the asking to end', () => !again.p.summary().asks.length);
  assert.deepEqual([again.p.list().boxes.find((b) => b.id === id)!.askFailed, lastAsk(again).end, lastAsk(again).steps], ['not_found', 'not_found', ['the box did not answer the look']]);
  await closed(tv);
  await tv.stop();
});

test('what a box said goes with its pairing: Forget removes it, and an answer that comes after Forget is not kept', async () => {
  const tv = await standIn({ sessionSlowMs: 60 });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.ok((w.state.get('appletv.asked') as Record<string, unknown>)[id]);
  w.p.startAsk(id);
  await until('the questions to be going', () => tv.asked.length > 8);
  const sent = tv.asked.length;
  w.p.forget(id);
  assert.deepEqual(w.state.get('appletv.asked'), {});
  // Forget closes the asking's connection at once: nothing more is asked with the forgotten keys.
  await closed(tv);
  await until('the asking to end', () => !w.p.summary().asks.length);
  await tick(150);
  assert.ok(tv.asked.length <= sent + 1, `${tv.asked.length - sent} more questions went out after Forget`);
  assert.equal(lastEnd(w), 'the box was forgotten meanwhile');
  assert.equal(lastAsk(w), undefined, 'a forgotten box leaves no trace behind');
  assert.equal(w.p.list().boxes.some((b) => b.askFailed), false);
  assert.deepEqual(w.state.get('appletv.asked'), {});
  assert.deepEqual(jobs(w), []);
  await closed(tv);
  await tv.stop();
});

test('State now marks an asking that outlived its work: one still going a minute past its limit, and a saved one this Core is not working on', async () => {
  const tv = await standIn({ quietTo: FIVE });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the first question to be out', () => tv.asked.length >= 1);
  assert.deepEqual(linkLine(w)!.broken, []);
  w.clock.t += 91_000;
  assert.deepEqual(linkLine(w)!.broken, ['1 asking(s) of a box still going a minute past its limit: nothing is ending it']);
  w.clock.t -= 91_000;
  w.state.set('appletv.job', { ...(w.state.get('appletv.job') as object), '0123456789ab': { what: 'ask', since: w.clock.t, until: w.clock.t + 20_000 } });
  assert.deepEqual(linkLine(w)!.broken, ['1 saved asking(s) that this run of Core is not working on: a job outlived its work']);
  tv.hangUp();
  await until('the asking to end', () => !w.p.summary().asks.length);
  await tv.stop();
});

test('of the apps on a box nothing but their number and Plex leaves Core: no other bundle id and no app name in any answer, log line, State now, the report or the state store', async () => {
  const apps: Record<string, string> = { 'com.plexapp.plex': 'Plex' };
  for (let i = 0; i < 60; i++) apps[`com.example.private-app-${i}`] = `Secret Films ${i}`;
  const tv = await standIn({ apps, talkative: true });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const emitted: string[] = [];
  const call = async (method: 'GET' | 'POST', url: string) => void emitted.push((await app.inject({ method, url })).body);
  await call('POST', `/api/appletvs/${id}/ask`);
  await call('GET', '/api/appletvs');
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  await call('GET', '/api/appletvs');
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => ({ ports: 1, packets: w.net.map(answerOf) });
  look.mark = (w.p as unknown as { d: { look: { mark: AppleTvLook['mark'] } } }).d.look.mark;
  const section = appleTvLines(await look.look(), null, (found) => w.p.said(found)).join('\n');
  emitted.push(section, ...w.logs, formatStateNow(stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() })), JSON.stringify([...w.state]));
  const all = emitted.join('\n');
  // The report has the whole trace of the asking: this is what the first real asking is read from.
  for (const want of  ["The last asking of box 1 (AppleTV14,1 · tvOS 27.2; 2026-11-16 10:00 UTC; only on the owner's tap): ended: answered", '     apps listed: 61', '     Plex among them: yes, by its bundle id (com.plexapp.plex)', '     FetchAttentionState: the box is awake', '     came without being asked for: TVSystemStatus x8, events of other names x8, answers nobody waited for x8'])
    assert.ok(section.includes(want), `the report says "${want}":\n${section}`);
  assert.match(section, /     _systemInfo: answered in \d+ ms: keys _c:dict\(0\) _t:number _x:number; content none/);
  // Never: another app, the identifiers we named ourselves with, the keys, where the box is.
  const keys = JSON.parse(w.secrets.get('appleTvPairings')!) as Record<string, Record<string, string>>;
  const never = ['private-app', 'Secret Films', 'com.example', 'SomethingNew', ...Object.values(tv.carried._systemInfo).filter((v): v is string => typeof v === 'string' && v !== 'CineHarbor' && v !== '170.18' && v !== 'iPhone10,6'), ...Object.values(keys[id]), tv.linkKeys!.in.toString('hex'), tv.linkKeys!.out.toString('hex'), HOME_TEXT, DEN_PSI, DEN_DEVICE, 'Den-Apple-TV'];
  assert.ok(never.length >= 12);
  for (const n of never) assert.ok(!all.toLowerCase().includes(n.toLowerCase()), `"${n}" was emitted`);
  // What we named ourselves with towards the box is made up, the same at every asking, and of the right shapes.
  assert.match(String(tv.carried._systemInfo._i), /^[0-9a-f]{12}$/);
  assert.match(String(tv.carried._systemInfo._pubID), /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/);
  await app.close();
  await closed(tv);
  await tv.stop();
});

// --- the independent check of the first slice -----------------------------------------------------------------------------
test('silence writes over nothing: an asking in which the box did not say which apps it has keeps what it said before, with the time it said it; one in which it said nothing changes nothing', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const asked = () => (w.state.get('appletv.asked') as Record<string, Record<string, unknown>>)[id];
  const run = async () => {
    assert.deepEqual(w.p.startAsk(id), { ok: true });
    await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  };
  await run();
  const first = w.clock.t;
  assert.deepEqual(asked(), { at: first, power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', appsAt: first });
  // An hour later the box says it is asleep and is silent about its apps.
  w.clock.t += 3600_000;
  w.inner.limits.askStepMs = 150;
  Object.assign(tv.script, { power: 1, quietTo: ['FetchLaunchableApplicationsEvent'] });
  await run();
  assert.deepEqual(asked(), { at: w.clock.t, power: 'asleep', powerAtEnd: 'asleep', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', appsAt: first });
  assert.deepEqual(boxNamed(w, 'Den Apple TV').asked, { at: w.clock.t, power: 'asleep', woke: false, plex: 'yes', plexAt: first });
  assert.equal(lastAsk(w).end, 'answered');
  const second = w.clock.t;
  // Then it answers nothing at all, closes at the first message, or seals out of step: the record stands as it was.
  for (const script of [{ quietTo: FIVE }, { quietTo: [], closeOn: '_systemInfo' }, { closeOn: undefined, wrongNonce: true }] as Partial<Script>[]) {
    w.clock.t += 60_000;
    Object.assign(tv.script, script);
    await run();
    assert.deepEqual(asked(), { at: second, power: 'asleep', powerAtEnd: 'asleep', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', appsAt: first }, JSON.stringify(script));
    assert.equal(lastAsk(w).end, 'nothing answered');
    assert.equal(boxNamed(w, 'Den Apple TV').askFailed, 'nothing_answered');
  }
  // When it says again which apps it has, and Plex is gone, that is what stands, with the new time.
  w.clock.t += 60_000;
  Object.assign(tv.script, { wrongNonce: false, power: 3, apps: { 'com.example.films': 'Films' } });
  await run();
  assert.deepEqual(asked(), { at: w.clock.t, power: 'awake', powerAtEnd: 'awake', apps: 1, plex: 'no', appsAt: w.clock.t });
  assert.equal(boxNamed(w, 'Den Apple TV').asked?.plexAt, null);
  await closed(tv);
  await tv.stop();
});

test('a box the asking woke is said as that', async () => {
  const tv = await standIn({ wakes: true });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual(boxNamed(w, 'Den Apple TV').asked, { at: w.clock.t, power: 'asleep', woke: true, plex: 'yes', plexAt: null });
  await closed(tv);
  await tv.stop();
});

test('Forget while the box is still being connected to: nothing is proven or asked with the forgotten keys', async () => {
  const tv = await standIn({ sessionSlowMs: 100 });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  const verifies = tv.heard.filter((h) => h === 'V1').length;
  // The connecting takes a moment; Forget comes in the middle of it.
  const inner = w.p as unknown as { connect: (h: string, p: number, l: number) => Promise<unknown> };
  const connect = inner.connect;
  inner.connect = async (h, p, l) => (await tick(120), connect(h, p, l));
  w.p.startAsk(id);
  await tick(40);
  w.p.forget(id);
  await until('the asking to end', () => !w.p.summary().asks.length);
  await closed(tv);
  assert.equal(tv.heard.filter((h) => h === 'V1').length, verifies, 'the forgotten keys were proven to the box');
  assert.deepEqual(tv.asked, []);
  assert.equal(lastEnd(w), 'the box was forgotten meanwhile');
  assert.equal(lastAsk(w), undefined, 'a forgotten box leaves no trace behind');
  await tv.stop();
});

test('Core stopping in the middle of an asking closes its connection at once, and the asking ends "cut by a restart": never as a forgotten box, and never asked again', async () => {
  const tv = await standIn({ quietTo: FIVE });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  // Nothing else would end this asking for a long while: the box is silent, a question waits five seconds, the whole asking thirty.
  w.p.startAsk(id);
  await until('the first question to be out', () => tv.asked.length >= 1);
  assert.equal(tv.open, 1);
  const t0 = Date.now();
  w.p.stop();
  await closed(tv);
  assert.ok(Date.now() - t0 < 1000, 'the connection was not closed by the stop');
  await until('the asking to end', () => !w.p.summary().asks.length);
  assert.equal(lastAsk(w).end, 'cut by a restart');
  assert.deepEqual(jobs(w), []);
  assert.equal(w.p.list().boxes.some((b) => b.askFailed), false);
  // The Core that starts next reads the same word and asks nothing.
  const connections = tv.connections;
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  await again.p.look();
  await tick(80);
  assert.equal(lastAsk(again).end, 'cut by a restart');
  assert.match(linkLine(again)!.state, /^idle · the last asking ended: cut by a restart, /);
  assert.equal(tv.connections, connections);
  await tv.stop();
});

test('pairing a box again drops what it said under the old pairing: the card shows no older answer, and nothing kept names Plex until it is asked again', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(boxNamed(w, 'Den Apple TV').asked?.plex, 'yes');
  // The box was reset (the usual reason to pair again): it has no Plex any more.
  w.clock.t += 5000;
  assert.ok(w.p.startPair(id).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(id, undefined, '7391');
  await until('paired anew', () => records(w)[0]?.pairedAt === w.clock.t);
  assert.equal(boxNamed(w, 'Den Apple TV').asked, null);
  assert.deepEqual(w.state.get('appletv.asked'), {});
  // The trace of the last asking was made under the old keys too: the report must not show it under the new pairing.
  assert.equal(lastAsk(w), undefined, 'a box paired again keeps no trace of an asking under its old pairing');
  await until('checked', () => !!records(w)[0].check);
  // A row whose record lost its keys (a Forget that failed half way) and is paired by a box: the same.
  w.state.set('appletv.asked', { [id]: { at: w.clock.t, power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', appsAt: w.clock.t } });
  w.secrets.delete('appleTvPairings');
  assert.ok(w.p.startPair(id).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(id, undefined, '7391');
  await until('paired', () => boxNamed(w, 'Den Apple TV').paired);
  assert.deepEqual(w.state.get('appletv.asked'), {});
  await until('checked', () => !!records(w)[0].check);
  await closed(tv);
  await tv.stop();
});

test("the asking's own timer of the whole asking closes the connection when nothing else ends it", async () => {
  const tv = await standIn({ quietTo: FIVE });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  // The machine's clock stands still here, so no question's own limit is ever cut short by "the time is over":
  // each would wait its full five seconds. Only the timer of the whole asking can end it early.
  w.inner.limits.askStepMs = 5000;
  w.inner.limits.askWholeMs = 250;
  const t0 = Date.now();
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.ok(Date.now() - t0 < 2000, `ended after ${Date.now() - t0} ms`);
  assert.ok(lastAsk(w).steps.includes('the time of the whole asking was over: the connection was closed'));
  assert.deepEqual(tv.asked, ['_systemInfo']);
  await closed(tv);
  await tv.stop();
});

// --- pass 4: the first real boxes ---------------------------------------------------------------------------------------------
test('the trace of the last asking is kept per box, and the report prints each under the number its box has in the list, with what kind of box it is and never its name', async () => {
  const tvA = await standIn();
  const tvB = await standIn({ needsSession: true });
  const w = world([den(tvA), study(tvB)]);
  const idA = await pairDen(w, tvA);
  const idB = boxNamed(w, 'Study Apple TV').id;
  assert.ok(w.p.startPair(idB).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(idB, undefined, '7391');
  await until('both paired and checked', () => records(w).length === 2 && records(w).every((r) => !!r.check));
  // Both are asked, one after the other, as the owner tapped on the three of his.
  w.p.startAsk(idA);
  await until('the first asking to end', () => !w.p.summary().asks.length);
  w.clock.t += 60_000;
  w.p.startAsk(idB);
  await until('the second asking to end', () => !w.p.summary().asks.length);
  const kept = w.state.get('appletv.asks') as Record<string, { at: number; end: string; says: string; steps: string[] }>;
  assert.deepEqual(Object.keys(kept).sort(), [idA, idB].sort());
  assert.deepEqual([kept[idA].says, kept[idA].end, kept[idB].says, kept[idB].end], ['AppleTV14,1 · tvOS 27.2', 'answered', 'AppleTV11,1 · tvOS 27.2', 'answered']);
  // Both boxes, one that needs the session and one that does not, went the one way.
  for (const k of [idA, idB]) assert.ok(kept[k].steps.some((l) => l.startsWith('_sessionStart: answered')) && !kept[k].steps.some((l) => l.includes('second try')));
  // The report: the look's boxes in its order (the study's box first here), each asking under its box's number.
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => ({ ports: 1, packets: [study(tvB), den(tvA)].map(answerOf) });
  look.mark = (w.p as unknown as { d: { look: { mark: AppleTvLook['mark'] } } }).d.look.mark;
  const found = await look.look();
  const section = appleTvLines(found, null, (f) => w.p.said(f)).join('\n');
  const order = found.asked ? found.boxes.map((b) => b.name) : [];
  const n = (name: string) => order.indexOf(name) + 1;
  assert.ok(section.includes(`The last asking of box ${n('Den Apple TV')} (AppleTV14,1 · tvOS 27.2; 2026-11-16 10:00 UTC; only on the owner's tap): ended: answered`), section);
  assert.ok(section.includes(`The last asking of box ${n('Study Apple TV')} (AppleTV11,1 · tvOS 27.2; 2026-11-16 10:01 UTC; only on the owner's tap): ended: answered`), section);
  assert.match(section, new RegExp(`  ${n('Den Apple TV')}\\. "Den Apple TV"`));
  // No name of a box stands in any line of an asking.
  const askings = section.slice(section.indexOf('The last asking of box'));
  assert.ok(!/Den|Study/.test(askings), askings);
  // A box that does not answer the look still has its asking printed, as that; Forget takes the trace with the box.
  assert.ok(w.p.said([]).rest.filter((l) => l.startsWith('The last asking of a paired box that did not answer this look (')).length === 2);
  w.p.forget(idA);
  assert.deepEqual(Object.keys(w.state.get('appletv.asks') as object), [idB]);
  await closed(tvA);
  await closed(tvB);
  await tvA.stop();
  await tvB.stop();
});

test('a box that refuses every question ends "refused" (not "nothing answered"): the card is told so, and nothing kept is changed', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  const kept = JSON.stringify(w.state.get('appletv.asked'));
  tv.script.refusesQuestions = true;
  w.clock.t += 60_000;
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(boxNamed(w, 'Den Apple TV').askFailed, 'questions_refused');
  assert.equal(lastAsk(w).end, 'refused');
  assert.match(linkLine(w)!.state, /^idle · the last asking ended: refused, /);
  assert.equal(JSON.stringify(w.state.get('appletv.asked')), kept, 'a refusal wrote over what the box had said');
  // A refusal of our keys (pair-verify) is another thing, with another word.
  tv.script.refusesQuestions = false;
  tv.script.forgot = true;
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').askFailed, lastAsk(w).end], ['refused', 'the keys were refused']);
  await closed(tv);
  await tv.stop();
});

test('a trace kept by the version before askings were kept per box is still printed, until an asking replaces it', async () => {
  const tv = await standIn();
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.state.set('appletv.lastAsk', { at: w.clock.t, end: 'nothing answered', steps: ['connected', 'TVRCSessionStart: the box said no in 2 ms (_ec 58822): keys _x:number', 'closed'] });
  const rest = w.p.said([]).rest;
  const at = rest.indexOf("The last asking of a paired box (kept before askings were kept per box) (2026-11-16 10:00 UTC; only on the owner's tap): ended: nothing answered");
  assert.ok(at >= 0, rest.join('\n'));
  assert.deepEqual(rest.slice(at + 1, at + 4), ['     connected', '     TVRCSessionStart: the box said no in 2 ms (_ec 58822): keys _x:number', '     closed']);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.ok(!w.p.said([]).rest.some((l) => l.includes('kept before askings were kept per box')));
  await closed(tv);
  await tv.stop();
});

test('a long answer of a real box does not lose its line in the report: every message sent is there', async () => {
  const tv = await standIn({ infoKeys: 14, needsSession: true });
  const w = world([den(tv)]);
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  const rest = w.p.said([]).rest;
  for (const name of ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchAttentionState (again, at the end)', '_sessionStop'])
    assert.ok(rest.some((l) => l.startsWith(`     ${name}:`) || l.startsWith(`     ${name} (`)), `${name} has no line in the report\n${rest.join('\n')}`);
  assert.ok(!rest.some((l) => l.includes('a line not printed')));
  assert.ok(rest.some((l) => l.startsWith('     _systemInfo: answered in') && l.endsWith('(cut)')));
  await closed(tv);
  await tv.stop();
});

// --- slice 2: the owner's orders --------------------------------------------------------------------------------------------
const lastOrder = (w: World, id: string) => ((w.state.get('appletv.acts') ?? {}) as Record<string, { at: number; endedAt: number; what: string; code: string; end: string; after?: string; says?: string; steps: string[] }>)[id];
/** Pairs the den box and asks it once (so that Plex's bundle id is kept), with short polls. */
async function readyDen(script: Partial<Script> = {}) {
  const tv = await standIn(script);
  const w = world([den(tv)]);
  w.inner.limits.pollMs = 20;
  const id = await pairDen(w, tv);
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  return { tv, w, id };
}

test('Wake, Put to sleep and Open Plex: each answers at once, runs behind a saved job, sends only its own key or launch, and the card gets what the box then said', async () => {
  const { tv, w, id } = await readyDen({ power: 1, sessionSlowMs: 30 });
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const sent = tv.asked.length;
  const t0 = Date.now();
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/order`, payload: { what: 'wake' } });
  assert.ok(Date.now() - t0 < 50, 'the request waited for the box');
  assert.deepEqual(r.json(), { ok: true });
  assert.deepEqual(Object.keys(w.state.get('appletv.job') as object), [id], 'the order was not saved before the box was reached');
  assert.equal(boxNamed(w, 'Den Apple TV').acting, 'wake');
  assert.equal(linkLine(w)!.state, 'busy with 1 box(es): giving an order (wake)');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(tv.asked.slice(sent), ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState', '_hidC', 'FetchAttentionState', '_sessionStop']);
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  const box = boxNamed(w, 'Den Apple TV');
  assert.deepEqual(box.act, { at: w.clock.t, what: 'wake', code: 'done', after: 'awake' });
  assert.deepEqual(box.power, { at: w.clock.t, state: 'awake', source: 'order' });
  assert.deepEqual(Object.keys(w.state.get('appletv.job') as object), []);
  assert.match(linkLine(w)!.state, /· the last order \(wake\) ended: sent and the box says it is awake, 0 min ago \(used only on the owner's tap\)$/);
  // Put to sleep, then Open Plex by the id the box listed when it was asked.
  w.clock.t += 60_000;
  assert.deepEqual(w.p.startOrder(id, 'sleep'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').act?.code, boxNamed(w, 'Den Apple TV').act?.after, boxNamed(w, 'Den Apple TV').power?.state], ['done', 'asleep', 'asleep']);
  w.clock.t += 60_000;
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(tv.launched, ['com.plexapp.plex']);
  // The box was put to sleep: Open Plex woke it first with the wake key alone, and the card says so.
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }, { _hBtS: 2, _hidC: 12 }, { _hBtS: 2, _hidC: 13 }]);
  assert.deepEqual([lastOrder(w, id).what, lastOrder(w, id).code, lastOrder(w, id).end], ['plex', 'done', 'sent']);
  assert.equal(boxNamed(w, 'Den Apple TV').act?.wokeFirst, true);
  assert.ok(w.p.said([]).rest.includes('     the box was not awake: woken first'));
  // The report: each box's last order under its number, the order's name first, and its trace; no name, no other app.
  const rest = w.p.said([]).rest;
  assert.ok(rest.includes("The last order to a paired box that did not answer this look (Open Plex; AppleTV14,1 · tvOS 27.2; 2026-11-16 10:02 UTC; only on the owner's tap): ended: sent"), rest.join('\n'));
  assert.ok(rest.includes('     Plex is listed now: opening it by its bundle id (com.plexapp.plex)'));
  assert.ok(rest.some((l) => l.startsWith('     _launchApp (try 1): answered in ')));
  assert.equal(tv.codesShown, 1, 'no order put a code on the TV');
  for (const never of ['_touchStart', '_tiStart', '_interest', '_hidT', '_mcc']) assert.ok(!tv.asked.includes(never), never);
  await app.close();
  await closed(tv);
  await tv.stop();
});

test('one job per box: an order is refused while the box is asked, given another order, paired or checked; Open Plex needs Plex\'s id from an asking; an order of no known kind is refused', async () => {
  const tv = await standIn({ sessionSlowMs: 60 });
  const w = world([den(tv)]);
  w.inner.limits.pollMs = 20;
  const id = await pairDen(w, tv);
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  // Never asked: Plex's id is not known, and nothing is sent.
  const before = tv.connections;
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: false, error: 'ask_first' });
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/order`, payload: { what: 'plex' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/order`, payload: { what: 'menu' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/order`, payload: {} })).statusCode, 400);
  assert.equal(tv.connections, before);
  // One at a time.
  assert.deepEqual(w.p.startOrder(id, 'wake'), { ok: true });
  assert.deepEqual(w.p.startOrder(id, 'wake'), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startOrder(id, 'sleep'), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startAsk(id), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startCheck(id), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.startPair(id), { ok: false, error: 'asking_now' });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.equal(tv.keys.length, 1, 'one order, not two');
  // An asking that found no Plex: still refused.
  tv.script.apps = { 'com.example.films': 'Films' };
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(boxNamed(w, 'Den Apple TV').plexKept, false);
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: false, error: 'ask_first' });
  // Not paired: refused before anything.
  assert.deepEqual(w.p.startOrder('0123456789ab', 'wake'), { ok: false, error: 'not_paired' });
  await app.close();
  await closed(tv);
  await tv.stop();
});

test('an order cut off by a restart of Core is closed as that and never sent again: the new Core connects to nothing', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  tv.script.quietTo = ['_hidC'];
  w.p.startOrder(id, 'wake');
  await until('the key to be out', () => tv.keys.length === 1);
  const connections = tv.connections;
  w.clock.t += 5000;
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  again.clock.t = w.clock.t;
  assert.deepEqual(Object.keys(again.state.get('appletv.job') as object), []);
  assert.deepEqual([lastOrder(again, id).what, lastOrder(again, id).code, lastOrder(again, id).end], ['wake', 'cut', 'cut by a restart']);
  await again.p.look();
  again.p.list();
  await tick(100);
  assert.equal(tv.connections, connections, 'the new Core gave the order again by itself');
  assert.equal(tv.keys.length, 1);
  assert.deepEqual([boxNamed(again, 'Den Apple TV').acting, boxNamed(again, 'Den Apple TV').act?.code], [null, 'cut']);
  assert.match(linkLine(again)!.state, /the last order \(wake\) ended: cut by a restart, /);
  // The old run ends by its own stop, and is written down as cut too.
  w.p.stop();
  await until('the old order to end', () => !w.p.summary().asks.length);
  assert.equal(lastOrder(w, id).end, 'cut by a restart');
  await closed(tv);
  await tv.stop();
});

test('Forget in the middle of an order closes its connection: nothing more is sent, and the box leaves no trace of the order', async () => {
  const { tv, w, id } = await readyDen({ power: 1, staysAsleep: true });
  w.inner.limits.pollMs = 300;
  w.p.startOrder(id, 'wake');
  await until('the key to be out', () => tv.keys.length === 1);
  const sent = tv.asked.length;
  w.p.forget(id);
  await closed(tv);
  await until('the order to end', () => !w.p.summary().asks.length);
  await tick(400);
  assert.ok(tv.asked.length <= sent + 1, `${tv.asked.length - sent} more messages after Forget`);
  assert.equal(lastOrder(w, id), undefined);
  assert.match(linkLine(w)!.state, /the last order \(wake\) ended: the box was forgotten meanwhile/);
  await tv.stop();
});

test('an order the box refuses, or does not answer, is said as that on the card; nothing is sent twice', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  tv.script.refusesOrders = true;
  w.p.startOrder(id, 'wake');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').act?.code, lastOrder(w, id).end], ['order_refused', 'the box refused it']);
  tv.script.refusesOrders = false;
  tv.script.quietTo = ['_hidC'];
  w.inner.limits.askStepMs = 100;
  w.p.startOrder(id, 'sleep');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').act?.code, lastOrder(w, id).end], ['order_unanswered', 'no answer to it']);
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }, { _hBtS: 2, _hidC: 12 }]);
  await closed(tv);
  await tv.stop();
});

test('an order cut off by a restart is the last order cut, and not the last asking: State now says nothing of an asking that was not cut', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  const asked = w.state.get('appletv.lastAsk');
  tv.script.quietTo = ['_hidC'];
  w.p.startOrder(id, 'wake');
  await until('the key to be out', () => tv.keys.length === 1);
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  assert.deepEqual(again.state.get('appletv.lastAsk'), asked, 'the cut order was written down as a cut asking');
  assert.equal(lastOrder(again, id).end, 'cut by a restart');
  assert.match(linkLine(again)!.state, /the last asking ended: answered, .* the last order \(wake\) ended: cut by a restart/);
  w.p.stop();
  await until('the old order to end', () => !w.p.summary().asks.length);
  await closed(tv);
  await tv.stop();
});

test('a kept bundle id that is not one of Plex\'s is never opened: Open Plex is not offered and is refused, and the card says to ask again', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  const all = w.state.get('appletv.asked') as Record<string, Record<string, unknown>>;
  w.state.set('appletv.asked', { [id]: { ...all[id], plexId: 'com.other.plex' } });
  assert.equal(boxNamed(w, 'Den Apple TV').plexKept, false);
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: false, error: 'ask_first' });
  await tick(50);
  assert.deepEqual(tv.launched, []);
  await closed(tv);
  await tv.stop();
});

// --- slice 3: the profile for Plex, and every kind of order in one report ---------------------------------------------------
test('the profiles of a box come with an asking and are shown by name on its card only; the owner\'s choice is saved at once and used to switch before Plex is opened', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p });
  const box = () => boxNamed(w, 'Den Apple TV');
  const keys = box().accounts!;
  assert.deepEqual(keys.map((a) => a.name).sort(), ['Den Profile', 'Study Profile']);
  assert.ok(keys.every((a) => /^[0-9a-f]{12}$/.test(a.key)), 'an account is named to the page by a handle, never by the box\'s id');
  assert.equal(box().profile, null);
  // Choosing one: saved at once, nothing is sent to the box.
  const before = tv.connections;
  const study = keys.find((a) => a.name === 'Study Profile')!.key;
  assert.deepEqual((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/profile`, payload: { account: study } })).json(), { ok: true });
  assert.equal(tv.connections, before);
  assert.equal(box().profile, study);
  assert.deepEqual(w.state.get('appletv.profile'), { [id]: 'acct-0002' });
  // A handle that is not one of the box's profiles, or not a handle at all, is refused.
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/profile`, payload: { account: '0123456789ab' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/profile`, payload: { account: 'acct-0002' } })).statusCode, 400);
  // Open Plex: the switch to the chosen profile, then the launch.
  w.p.startOrder(id, 'plex');
  await until('the order to end', () => !box().acting);
  assert.deepEqual(tv.switched, ['acct-0002']);
  assert.deepEqual(tv.launched, ['com.plexapp.plex']);
  assert.deepEqual([box().act?.code, box().act?.profile], ['done', 'switched']);
  // "None: do not change".
  await app.inject({ method: 'POST', url: `/api/appletvs/${id}/profile`, payload: { account: null } });
  assert.equal(box().profile, null);
  w.p.startOrder(id, 'plex');
  await until('the order to end', () => !box().acting);
  assert.deepEqual([tv.switched.length, box().act?.profile], [1, 'none']);
  await app.close();
  await closed(tv);
  await tv.stop();
});

test('a profile list is never in a log line, State now, the report or a trace: only how many, and whether one is chosen', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  w.p.setProfile(id, boxNamed(w, 'Den Apple TV').accounts![0].key);
  w.p.startOrder(id, 'plex');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  const look = new AppleTvLook();
  (look as unknown as { ask: unknown }).ask = async () => ({ ports: 1, packets: w.net.map(answerOf) });
  look.mark = (w.p as unknown as { d: { look: { mark: AppleTvLook['mark'] } } }).d.look.mark;
  const section = appleTvLines(await look.look(), null, (found) => w.p.said(found)).join('\n');
  const all = [section, ...w.logs, formatStateNow(stateNow({ now: w.clock.t, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }))].join('\n');
  assert.ok(section.includes('Profiles of box 1: 2 known (names never printed); one chosen for Plex: yes'), section);
  assert.ok(section.includes('     user accounts: 2') && section.includes('     switched to the chosen account: answered'));
  const handles = boxNamed(w, 'Den Apple TV').accounts!.map((a) => a.key);
  for (const never of ['Den Profile', 'Study Profile', 'acct-0001', 'acct-0002', ...handles]) assert.ok(!all.includes(never), `"${never}" was emitted`);
  await closed(tv);
  await tv.stop();
});

test('a box that no longer lists the chosen profile lets the choice go at its next asking; silence keeps the list; Forget and a new pairing take both away', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  w.p.setProfile(id, boxNamed(w, 'Den Apple TV').accounts!.find((a) => a.name === 'Study Profile')!.key);
  // The box says nothing of its profiles: the list and the choice stay.
  tv.script.accounts = null;
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(boxNamed(w, 'Den Apple TV').accounts!.length, 2);
  assert.ok(boxNamed(w, 'Den Apple TV').profile);
  // It lists other profiles now: the choice goes.
  tv.script.accounts = { 'acct-0001': 'Den Profile' };
  w.clock.t += 60_000;
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').accounts!.length, boxNamed(w, 'Den Apple TV').profile], [1, null]);
  w.p.setProfile(id, boxNamed(w, 'Den Apple TV').accounts![0].key);
  // Pairing again takes the profiles and the choice away.
  w.clock.t += 5000;
  assert.ok(w.p.startPair(id).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(id, undefined, '7391');
  await until('paired anew', () => records(w)[0]?.pairedAt === w.clock.t);
  await until('checked', () => !!records(w)[0].check);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').accounts, boxNamed(w, 'Den Apple TV').profile], [null, null]);
  for (const key of ['appletv.accounts', 'appletv.profile', 'appletv.ordersByKind']) assert.deepEqual(Object.keys((w.state.get(key) ?? {}) as object), [], key);
  await closed(tv);
  await tv.stop();
});

test('the report shows the last order of each kind of a box: wake, put to sleep and Open Plex, each with its trace', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  for (const what of ['wake', 'sleep', 'plex'] as const) {
    w.clock.t += 60_000;
    w.p.startOrder(id, what);
    await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  }
  // A second wake replaces the first wake only.
  w.clock.t += 60_000;
  w.p.startOrder(id, 'wake');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  const rest = w.p.said([]).rest;
  const heads = rest.filter((l) => l.startsWith('The last order to'));
  assert.deepEqual(heads.map((l) => l.match(/\((Wake|Put to sleep|Open Plex);/)?.[1]), ['Wake', 'Put to sleep', 'Open Plex']);
  assert.ok(heads[0].includes('10:04 UTC') && heads[1].includes('10:02 UTC') && heads[2].includes('10:03 UTC'), heads.join('\n'));
  assert.ok(rest.includes('     _hidC (sleep): answered in 0 ms: keys _c:dict(0) _t:number _x:number; content none') || rest.some((l) => l.startsWith('     _hidC (sleep): answered')));
  // The card still shows the very last order.
  assert.equal(boxNamed(w, 'Den Apple TV').act?.what, 'wake');
  // Forget takes them all.
  w.p.forget(id);
  assert.deepEqual(w.state.get('appletv.ordersByKind'), {});
  await closed(tv);
  await tv.stop();
});

// --- the check of slice 3 ---------------------------------------------------------------------------------------------------
test("an account's handle towards the page is keyed with this install's secret and the box: the same account has another handle on another box and another install, and no plain hash finds it", async () => {
  const crypto = await import('node:crypto');
  const tvA = await standIn();
  const tvB = await standIn();
  const w = world([den(tvA), study(tvB)]);
  const idA = await pairDen(w, tvA);
  const idB = boxNamed(w, 'Study Apple TV').id;
  assert.ok(w.p.startPair(idB).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(idB, undefined, '7391');
  await until('both paired and checked', () => records(w).length === 2 && records(w).every((r) => !!r.check));
  for (const id of [idA, idB]) {
    w.p.startAsk(id);
    await until('the asking to end', () => !w.p.summary().asks.length);
  }
  const keyOf = (name: string, box: string) => w.p.list().boxes.find((b) => b.name === box)!.accounts!.find((a) => a.name === name)!.key;
  const a = keyOf('Den Profile', 'Den Apple TV');
  const b = keyOf('Den Profile', 'Study Apple TV');
  assert.notEqual(a, b, 'one account had one handle on two boxes');
  for (const plain of [crypto.createHash('sha256').update('account:acct-0001').digest('hex').slice(0, 12), crypto.createHash('sha256').update('acct-0001').digest('hex').slice(0, 12)]) assert.notEqual(a, plain);
  // Another install (another secret) gives the same account on the same box another handle.
  const other = world([den(tvA)], { state: w.state, secrets: new Map([...w.secrets].map(([k, v]) => [k, k === 'appleTvSalt' ? 'ab'.repeat(32) : v])) });
  assert.notEqual(other.p.list().boxes.find((x) => x.id === idA)?.accounts?.find((x) => x.name === 'Den Profile')?.key, a);
  // The handle still chooses the account.
  assert.deepEqual(w.p.setProfile(idA, a), { ok: true });
  assert.deepEqual(w.state.get('appletv.profile'), { [idA]: 'acct-0001' });
  await closed(tvA);
  await closed(tvB);
  await tvA.stop();
  await tvB.stop();
});

test('a chosen profile the box no longer lists is let go with a mark and its time, which the card shows until the owner chooses again', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  const study = boxNamed(w, 'Den Apple TV').accounts!.find((a) => a.name === 'Study Profile')!.key;
  w.p.setProfile(id, study);
  assert.equal(boxNamed(w, 'Den Apple TV').profileLost, null);
  tv.script.accounts = { 'acct-0001': 'Den Profile' };
  w.clock.t += 60_000;
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual([boxNamed(w, 'Den Apple TV').profile, boxNamed(w, 'Den Apple TV').profileLost], [null, w.clock.t]);
  // Choosing again (a profile, or "None") clears the mark.
  w.p.setProfile(id, null);
  assert.equal(boxNamed(w, 'Den Apple TV').profileLost, null);
  // And Forget takes it with the rest.
  w.state.set('appletv.profileLost', { [id]: w.clock.t });
  w.p.forget(id);
  assert.deepEqual(w.state.get('appletv.profileLost'), {});
  await closed(tv);
  await tv.stop();
});

// --- slice 3, pass 2 --------------------------------------------------------------------------------------------------------
test('Open Plex has forty seconds in all, for the box to settle after a switch and two more tries; the other orders keep thirty', async () => {
  const { tv, w, id } = await readyDen({ power: 3, sessionSlowMs: 200 });
  for (const [what, ms] of [['plex', 40_000], ['wake', 30_000]] as const) {
    assert.deepEqual(w.p.startOrder(id, what), { ok: true });
    const job = (w.state.get('appletv.job') as Record<string, { since: number; until: number }>)[id];
    assert.equal(job.until - job.since, ms, what);
    await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  }
  await closed(tv);
  await tv.stop();
});

test('an Open Plex whose launch was refused twice after a switch ends as switched, with Plex perhaps open, not as refused', async () => {
  const { tv, w, id } = await readyDen({ power: 3, launchRefusals: 9 });
  w.inner.limits.launchGapMs = 20;
  const key = boxNamed(w, 'Den Apple TV').accounts!.find((a) => a.name === 'Den Profile')!.key;
  w.p.setProfile(id, key);
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  const act = boxNamed(w, 'Den Apple TV').act!;
  assert.deepEqual([act.code, act.profile], ['plex_after_switch', 'switched']);
  assert.equal(tv.launched.length, 2);
  assert.equal((w.state.get('appletv.acts') as Record<string, { end: string }>)[id].end, 'the profile was switched and the second request to open plex was not taken');
  await closed(tv);
  await tv.stop();
});

// --- the remote (slice 3, pass 2: P7-6 to P7-9) -----------------------------------------------------------------------------
type RemoteRec = { openedAt: number; closedAt: number | null; end: string | null; keys: Record<string, number>; answers: Record<string, number>; steps: string[] };
const remoteOf = (w: World, id: string) => (w.state.get('appletv.remote') as Record<string, RemoteRec> | undefined)?.[id];
const tap = (n: number) => [{ _hBtS: 1, _hidC: n }, { _hBtS: 2, _hidC: n }];

test("the mini player's controls of an Apple TV's play reach the box as its own keys: Play/Pause, Back, and the volume keys pyatv names", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  await closed(tv);
  const { AppleTvMini } = await import('../src/tv/appletv/mini.ts');
  const player = { id: 'STUDY-PLAYER', product: 'Plex for Apple TV', address: HOME_TEXT };
  let playing: { state: 'playing' | 'paused' } | null = { state: 'playing' };
  const mini = new AppleTvMini({
    sessions: async () => (playing ? [{ box: id, ratingKey: '777', state: playing.state, player }] : []),
    key: async (box, key, p) => {
      const r = await w.p.remoteKey(box, key, p);
      if (key === 'menu') playing = null;
      if (key === 'play_pause' && playing) playing.state = 'paused';
      return r;
    },
  });
  mini.limits = { sessionsMs: 500, keyMs: 3000, stopMs: 200, everyMs: 10 };
  assert.deepEqual(await mini.act(id, 'pause', undefined, '777'), { ok: true });
  assert.deepEqual(await mini.act(id, 'volume', 'up', '777'), { ok: true });
  assert.deepEqual(await mini.act(id, 'volume', 'down', '777'), { ok: true });
  assert.deepEqual(await mini.act(id, 'stop', undefined, '777'), { ok: true });
  assert.deepEqual(tv.keys, [...tap(14), ...tap(8), ...tap(9), ...tap(5)]);
  w.p.remoteClose(id);
  await closed(tv);
  await tv.stop();
});

test('the remote keeps one connection to a box while it is used: each tap is one key, sent in the order tapped, and it closes after a minute without a key', async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  await closed(tv);
  w.inner.limits.remoteIdleMs = 400;
  const before = tv.connections;
  tv.mostOpen = 0;
  assert.deepEqual(w.p.remoteOpen(id), { ok: true });
  const said = await Promise.all([w.p.remoteKey(id, 'up'), w.p.remoteKey(id, 'select'), w.p.remoteKey(id, 'up')]);
  assert.deepEqual(said, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual([tv.connections - before, tv.mostOpen], [1, 1]);
  assert.deepEqual(tv.keys, [...tap(1), ...tap(6), ...tap(1)]);
  await until('the remote to close after no key', () => tv.open === 0 && remoteOf(w, id)?.closedAt != null);
  const rec = remoteOf(w, id)!;
  assert.deepEqual([rec.keys, rec.answers, rec.end], [{ up: 2, select: 1 }, { answered: 3, refused: 0, no_answer: 0 }, 'no key for a minute']);
  assert.ok(tv.asked.includes('_sessionStop'), 'the session was not stopped');
  // A key after that opens it again, on a new connection; the page's close closes it at once.
  assert.deepEqual(await w.p.remoteKey(id, 'menu'), { ok: true });
  assert.equal(tv.connections - before, 2);
  w.p.remoteClose(id);
  await until('closed by the page', () => tv.open === 0);
  assert.equal(remoteOf(w, id)!.end, 'closed by the page');
  await tv.stop();
});

test('a key while an asking, an order, a check or a pairing runs on that box is refused; an order closes the remote first, so a box never has two connections', async () => {
  const { tv, w, id } = await readyDen({ power: 3, sessionSlowMs: 40 });
  await closed(tv);
  assert.deepEqual(w.p.startAsk(id), { ok: true });
  assert.deepEqual(await w.p.remoteKey(id, 'up'), { ok: false, error: 'busy' });
  assert.deepEqual(w.p.remoteOpen(id), { ok: false, error: 'busy' });
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.deepEqual(w.p.startCheck(id), { ok: true });
  assert.deepEqual(await w.p.remoteKey(id, 'up'), { ok: false, error: 'busy' });
  await until('the check to end', () => !boxNamed(w, 'Den Apple TV').checking);
  await closed(tv);
  tv.mostOpen = 0;
  assert.deepEqual(await w.p.remoteKey(id, 'up'), { ok: true });
  assert.deepEqual(w.p.startOrder(id, 'wake'), { ok: true });
  assert.equal(remoteOf(w, id)!.end, 'an order or an asking began');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  await closed(tv);
  assert.equal(tv.mostOpen, 1, 'two connections to one box at once');
  // Not paired: refused, nothing is sent.
  assert.deepEqual(await w.p.remoteKey('0123456789ab', 'up'), { ok: false, error: 'not_paired' });
  assert.deepEqual(await w.p.remoteKey(id, 'siri' as never), { ok: false, error: 'bad_key' });
  await tv.stop();
});

test('Forget and the stop of Core close the remote; one cut off by a crash is closed at the next start, and nothing is sent again', async () => {
  const one = await readyDen({ power: 3 });
  assert.deepEqual(await one.w.p.remoteKey(one.id, 'up'), { ok: true });
  assert.deepEqual(one.w.p.forget(one.id), { ok: true });
  await until('closed by Forget', () => one.tv.open === 0);
  assert.equal(remoteOf(one.w, one.id), undefined, 'the remote of a forgotten box was kept');
  await one.tv.stop();
  const two = await readyDen({ power: 3 });
  assert.deepEqual(await two.w.p.remoteKey(two.id, 'up'), { ok: true });
  two.w.p.stop();
  await until('closed by the stop', () => two.tv.open === 0);
  assert.equal(remoteOf(two.w, two.id)!.end, 'Core was stopping');
  // A crash leaves the remote open in the store: the next start closes it, and connects to nothing.
  two.w.state.set('appletv.remote', { [two.id]: { ...remoteOf(two.w, two.id)!, closedAt: null, end: null } });
  const keys = two.tv.keys.length;
  const connections = two.tv.connections;
  const again = world([den(two.tv)], { state: two.w.state, secrets: two.w.secrets });
  assert.equal(remoteOf(again, two.id)!.end, 'cut by a restart');
  assert.equal(typeof remoteOf(again, two.id)!.closedAt, 'number');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([two.tv.keys.length, two.tv.connections], [keys, connections]);
  await two.tv.stop();
});

test("the report prints each box's remote: the keys by name and count, the answers, how it ended, and its trace; State now says it is open", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  for (const key of ['up', 'up', 'home', 'play_pause'] as const) assert.deepEqual(await w.p.remoteKey(id, key), { ok: true });
  assert.match(linkLine(w)!.state, /the remote is open on 1 box\(es\)/);
  w.p.remoteClose(id);
  await until('closed', () => tv.open === 0 && remoteOf(w, id)?.closedAt != null);
  assert.doesNotMatch(linkLine(w)!.state, /the remote is open/);
  const rest = w.p.said([]).rest;
  const head = rest.findIndex((l) => l.startsWith('The remote of a paired box that did not answer this look ('));
  assert.ok(head >= 0, rest.join('\n'));
  assert.match(rest[head], /\(opened 2026-\d\d-\d\d \d\d:\d\d UTC; only on the owner's taps\): keys up x2, home x1, play_pause x1; answered 4, refused 0, no answer 0; ended: closed by the page$/);
  const steps = rest.slice(head + 1).filter((l) => l.startsWith('     '));
  assert.ok(steps.some((l) => l.startsWith('     _hidC (home, down): answered in ')));
  assert.ok(steps.some((l) => l === '     connected'));
  for (const l of rest) assert.ok(!/Den|127\.0|acct-/.test(l), l);
  await tv.stop();
});

test('the remote is used through its three routes: open, a key by its name, close; a key not known is refused', async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  const app = Fastify();
  // Plex knows one player, Plex for Apple TV at the box's address.
  const known = { id: 'ATV-PLAYER', product: 'Plex for Apple TV', address: HOME_TEXT };
  await app.register(appleTvRoutes, { pairing: w.p, player: async (p: string) => (p === known.id ? known : null) });
  // From the mini player: a player Plex does not know is never taken for the box; the one it knows is proved first.
  const unknown = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/open`, payload: { player: 'NOT-PLAYING' } });
  assert.deepEqual([unknown.statusCode, unknown.json()], [409, { ok: false, error: 'unsure_box' }]);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/open`, payload: { player: known.id } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/close` })).statusCode, 200);
  await until('closed', () => tv.open === 0);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/open` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/key`, payload: { key: 'siri' } })).statusCode, 400);
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/key`, payload: { key: 'left' } });
  assert.deepEqual([r.statusCode, r.json()], [200, { ok: true }]);
  assert.deepEqual(tv.keys, tap(3));
  assert.equal((await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/close` })).statusCode, 200);
  await until('closed', () => tv.open === 0);
  await app.close();
  await tv.stop();
});

test("a Plex player is taken for a paired Apple TV only when it is Plex for Apple TV at an address that exactly one box gave in a look under a minute old", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  const at = [127, 0, 0, 1].join('.');
  const atv = { product: 'Plex for Apple TV', address: at };
  assert.deepEqual(w.p.boxForPlayer(atv), { id, name: 'Den Apple TV' });
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Android (TV)', address: at }), null);
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Apple TV', address: [10, 0, 0, 9].join('.') }), null);
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Apple TV' }), null);
  // A look of more than a minute is not used (an address may have moved); a new one starts in the background a
  // little before that, so the button does not blink while something plays.
  w.clock.t += 61_000;
  const looks = w.looks;
  assert.equal(w.p.boxForPlayer(atv), null);
  await until('a new look', () => w.looks > looks && w.p.boxForPlayer(atv)?.id === id);
  w.clock.t += 45_000;
  const before = w.looks;
  assert.equal(w.p.boxForPlayer(atv)?.id, id, 'a look of 45 s is still used');
  await until('the look renewed before it is a minute old', () => w.looks > before);
  // A forgotten box is no Apple TV of the remote's.
  w.p.forget(id);
  assert.equal(w.p.boxForPlayer(atv), null);
  await closed(tv);
  await tv.stop();
});

test('two Apple TVs that give one address match neither, also when only one of them is paired', async () => {
  const tvA = await standIn({ power: 3 });
  const tvB = await standIn({ power: 3 });
  const w = world([den(tvA), study(tvB)]);
  const id = await pairDen(w, tvA);
  const atv = { product: 'Plex for Apple TV', address: HOME_TEXT };
  assert.equal(w.p.boxForPlayer(atv), null, 'one paired box and another box at the same address');
  await closed(tvA);
  await tvA.stop();
  await tvB.stop();
  assert.ok(id);
});

/** Two boxes at two loopback addresses, both paired: Den (A) at .1, Study (B) at .2. */
async function twoAt() {
  const tvA = await standIn({ power: 3 });
  const tvB = await standIn({ power: 3, listenOn: [127, 0, 0, 2].join('.') });
  const w = world([den(tvA, { ip: [127, 0, 0, 1] }), study(tvB, { ip: [127, 0, 0, 2] })]);
  const a = await pairDen(w, tvA);
  const b = boxNamed(w, 'Study Apple TV').id;
  assert.ok(w.p.startPair(b).ok);
  await until('the code', () => w.p.list().pairing?.state === 'code');
  w.p.sendCode(b, undefined, '7391');
  await until('both paired and checked', () => records(w).length === 2 && records(w).every((r) => !!r.check));
  await closed(tvA);
  await closed(tvB);
  return { tvA, tvB, w, a, b };
}
const P1 = [127, 0, 0, 1].join('.');
const P2 = [127, 0, 0, 2].join('.');

test("the mini player's remote is bound to the player: after two boxes swapped addresses, the remote of the box the page names is refused and nothing reaches either box", async () => {
  const { tvA, tvB, w, a, b } = await twoAt();
  // Matched at T: the player at .1 is Den.
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Apple TV', address: P1 })?.id, a);
  // Five minutes later the two boxes swapped addresses; Plex plays on Study, now at .1. The page still names Den.
  w.clock.t += 5 * 60_000;
  w.net = [den(tvA, { ip: [127, 0, 0, 2] }), study(tvB, { ip: [127, 0, 0, 1] })];
  const [ca, cb] = [tvA.connections, tvB.connections];
  const player = { id: 'ATV-PLAYER', product: 'Plex for Apple TV', address: P1 };
  assert.deepEqual(await w.p.remoteOpenFor(a, player), { ok: false, error: 'unsure_box' });
  assert.deepEqual(await w.p.remoteKey(a, 'play_pause', player), { ok: false, error: 'unsure_box' });
  assert.deepEqual([tvA.connections - ca, tvB.connections - cb, tvA.keys, tvB.keys], [0, 0, [], []]);
  assert.match(remoteOf(w, a)!.steps.join('\n'), /the Apple TV that plays could not be told for certain: not connected/);
  // The fresh look gives .1 to Study: that is the one the mini player now offers.
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Apple TV', address: P1 })?.id, b);
  await tvA.stop();
  await tvB.stop();
});

test("the mini player's remote is refused when the box moved and another Apple TV took its old address", async () => {
  const tv = await standIn({ power: 3 });
  const w = world([den(tv, { ip: [127, 0, 0, 1] })]);
  const id = await pairDen(w, tv);
  await closed(tv);
  w.clock.t += 2 * 60_000;
  // Den moved to .2; a box nobody paired here answers at .1, where Plex says the player is.
  w.net = [den(tv, { ip: [127, 0, 0, 2] }), { name: 'Kitchen Apple TV', host: 'Kitchen-Apple-TV', port: tv.port, psi: 'KITCHEN-PSI', ip: [127, 0, 0, 1] }];
  const before = tv.connections;
  assert.deepEqual(await w.p.remoteOpenFor(id, { id: 'ATV-PLAYER', product: 'Plex for Apple TV', address: P1 }), { ok: false, error: 'unsure_box' });
  assert.deepEqual([tv.connections - before, tv.keys], [0, []]);
  assert.equal(w.p.boxForPlayer({ product: 'Plex for Apple TV', address: P1 }), null);
  await tv.stop();
});

test("the mini player's remote connects when a fresh look gives the player's address to exactly that box, and a key from another player opens its own connection", async () => {
  const { tvA, tvB, w, a } = await twoAt();
  w.clock.t += 2 * 60_000;
  const looks = w.looks;
  const player = { id: 'ATV-PLAYER', product: 'Plex for Apple TV', address: P1 };
  assert.deepEqual(await w.p.remoteOpenFor(a, player), { ok: true });
  assert.ok(w.looks > looks, 'no fresh look was made before connecting');
  assert.deepEqual(await w.p.remoteKey(a, 'select', player), { ok: true });
  assert.deepEqual([tvA.keys, tvB.keys], [tap(6), []]);
  // The card's remote of the same box uses that connection (the box was proved by its keys).
  const n = tvA.connections;
  assert.deepEqual(await w.p.remoteKey(a, 'up'), { ok: true });
  assert.equal(tvA.connections, n);
  // A player Plex does not know (or that is not Plex for Apple TV) is never taken for the box.
  assert.deepEqual(await w.p.remoteOpenFor(a, null), { ok: false, error: 'unsure_box' });
  assert.deepEqual(await w.p.remoteOpenFor(a, { id: 'X', product: 'Plex for Android (TV)', address: P1 }), { ok: false, error: 'unsure_box' });
  w.p.remoteClose(a);
  await until('closed', () => tvA.open === 0);
  await tvA.stop();
  await tvB.stop();
});

// --- the power of each box (P1 to P5) ---------------------------------------------------------------------------------------
type PowerRec = { state: string; at: number; source: string };
const powerOf = (w: World, id: string) => (w.state.get('appletv.power') as Record<string, PowerRec> | undefined)?.[id];

test('every order ends with the power it last read, and Open Plex that went through leaves the box awake: the card then offers Put to sleep, never Wake', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  assert.equal(powerOf(w, id)?.source, 'asking');
  w.clock.t += 60_000;
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(powerOf(w, id), { state: 'awake', at: w.clock.t, source: 'order' });
  assert.deepEqual(boxNamed(w, 'Den Apple TV').power, { state: 'awake', at: w.clock.t, source: 'order' });
  w.clock.t += 60_000;
  assert.deepEqual(w.p.startOrder(id, 'sleep'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(powerOf(w, id), { state: 'asleep', at: w.clock.t, source: 'order' });
  await closed(tv);
  await tv.stop();
});

test("an Open Plex whose launch went through is awake even when the box did not say so after it", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  tv.script.quietTo = ['FetchAttentionState'];
  w.inner.limits.askStepMs = 300;
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.equal(boxNamed(w, 'Den Apple TV').act?.code, 'done');
  assert.equal(powerOf(w, id)?.state, 'awake');
  await closed(tv);
  await tv.stop();
});

test("the page's power read asks the power question only, once a minute per box, one at a time; two pages at once make one read", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  await closed(tv);
  // Known from the asking a moment ago: no read.
  const c0 = tv.connections;
  await w.p.readPowers();
  assert.equal(tv.connections, c0, 'a box known less than a minute ago was read');
  w.clock.t += 2 * 60_000;
  const from = tv.asked.length;
  tv.mostOpen = 0;
  await Promise.all([w.p.readPowers(), w.p.readPowers()]);
  await closed(tv);
  assert.equal(tv.connections - c0, 1, 'two pages made two reads');
  assert.deepEqual(tv.asked.slice(from), ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState', '_sessionStop']);
  assert.deepEqual(tv.keys, [], 'the read sent a key');
  assert.deepEqual(powerOf(w, id), { state: 'awake', at: w.clock.t, source: 'read' });
  const trace = (w.state.get('appletv.powerReads') as Record<string, { steps: string[] }>)[id].steps;
  assert.equal(trace[0], 'power read for the page: only the power question is asked; nothing is changed on the box');
  // Again within the minute: nothing; a minute later, once more.
  await w.p.readPowers();
  assert.equal(tv.connections - c0, 1);
  w.clock.t += 61_000;
  await w.p.readPowers();
  await closed(tv);
  assert.equal(tv.connections - c0, 2);
  assert.match(w.p.said([]).rest.join('\n'), /The last power read for the page of a paired box that did not answer this look \(.* UTC; never sends anything but the power question\): ended: awake/);
  await tv.stop();
});

test('the power read leaves a box alone while it is asked, ordered, checked or held by the remote, and an owner\'s tap ends a read under way', async () => {
  const { tv, w, id } = await readyDen({ power: 3, sessionSlowMs: 60 });
  await closed(tv);
  w.clock.t += 2 * 60_000;
  assert.deepEqual(w.p.startOrder(id, 'wake'), { ok: true });
  const c0 = tv.connections;
  await w.p.readPowers();
  assert.equal(tv.connections, c0 + 0, 'a box held by an order was read');
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  await closed(tv);
  // A read under way, and the owner taps an order: the read ends, the order has the box alone.
  w.clock.t += 2 * 60_000;
  tv.mostOpen = 0;
  const reading = w.p.readPowers();
  await until('the read to connect', () => tv.open === 1);
  assert.deepEqual(w.p.startOrder(id, 'sleep'), { ok: true });
  await reading;
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  await closed(tv);
  assert.equal(tv.mostOpen, 1, 'the read and the order were connected at once');
  assert.equal((w.state.get('appletv.powerReads') as Record<string, { end: string }>)[id].end, 'an order or an asking began');
  assert.equal(powerOf(w, id)?.source, 'order');
  await tv.stop();
});

test('a Plex session that plays from the box makes it awake, and State now says each box\'s power, since when and by what', async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  w.clock.t += 60_000;
  w.p.notePlaying(id);
  assert.deepEqual(powerOf(w, id), { state: 'awake', at: w.clock.t, source: 'plex' });
  const line = stateNow({ now: w.clock.t + 120_000, get: <T>(k: string) => (w.state.get(k) as T) ?? null, holds: [], engines: { phase: 'ready' }, appleTv: w.p.summary() }).find((l) => l.machine === 'Apple TV power');
  assert.ok(line, 'no State now line');
  assert.match(line!.state, /^box 1: awake for 2 min \(a Plex session\)$/);
  await closed(tv);
  await tv.stop();
});

test("the match of a Plex player to a box says why it was not made, in plain words with no address", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  const at = HOME_TEXT;
  assert.deepEqual(w.p.matchOf({ product: 'Plex for Apple TV', address: at }), { id, name: 'Den Apple TV' });
  assert.deepEqual(w.p.matchOf({ product: 'Plex for iOS', address: at }), { why: 'not Plex for Apple TV' });
  assert.deepEqual(w.p.matchOf({ product: 'Plex for Apple TV' }), { why: 'Plex gave no address' });
  assert.deepEqual(w.p.matchOf({ product: 'Plex for Apple TV', address: [10, 0, 0, 9].join('.') }), { why: 'no box gave that address in the last look' });
  w.clock.t += 61_000;
  assert.deepEqual(w.p.matchOf({ product: 'Plex for Apple TV', address: at }), { why: 'no look under a minute old (one was started)' });
  w.p.forget(id);
  assert.deepEqual(w.p.matchOf({ product: 'Plex for Apple TV', address: at }), { why: 'no Apple TV is paired here' });
  await closed(tv);
  await tv.stop();
});

test('the address form of a player is said without the address', () => {
  assert.equal(addressForm([192, 168, 1, 40].join('.')), 'IPv4 private');
  assert.equal(addressForm([10, 1, 2, 3].join('.')), 'IPv4 private');
  assert.equal(addressForm([172, 20, 0, 5].join('.')), 'IPv4 private');
  assert.equal(addressForm([100, 64, 0, 9].join('.')), 'IPv4 other');
  assert.equal(addressForm(['fe80', '', '1'].join(':')), 'IPv6 link-local');
  assert.equal(addressForm(['fd00', '', '5'].join(':')), 'IPv6');
  assert.equal(addressForm(undefined), 'none');
  assert.equal(addressForm('a-host-name'), 'a name');
});

// --- play a title on an Apple TV (A1 to A5; L1 to L4 after the first real tries) -------------------------------------------
const ITEM = { ratingKey: '4242', server: 'abcdef0123456789', kind: 'movie' as const };
const linkOf = (form: string) =>
  ({
    a: 'plex://play/?metadataKey=%2Flibrary%2Fmetadata%2F4242&metadataType=1&server=abcdef0123456789',
    b: 'plex://server://abcdef0123456789/com.plexapp.plugins.library/library/metadata/4242?autoPlay=1',
    c: 'plex://preplay/?metadataKey=%2Flibrary%2Fmetadata%2F4242&metadataType=1&server=abcdef0123456789',
    d: 'https://app.plex.tv/desktop/#!/server/abcdef0123456789/details?key=%2Flibrary%2Fmetadata%2F4242',
  })[form]!;
/** Plex's sessions as the watch reads them; null: Plex did not answer. */
const sessionsSay = (w: World, list: { ratingKey: string; product?: string; address?: string; state?: string }[] | null) => ((w.inner as unknown as { plexSessions: unknown }).plexSessions = async () => list);
/** Short waits for the tests: Plex's settle before the link, and the watch after it. */
const quick = (w: World, watchMs = 200) => {
  // These tests are of the link way (kept, unused, behind `PLAY_BY`): the pairing is set to it.
  (w.inner as unknown as { playBy: string }).playBy = 'link';
  Object.assign(w.inner.limits, { playSettleColdMs: 60, playSettleWarmMs: 20, watchMs, watchEveryMs: 20 });
};
const mine = (key = '4242') => [{ ratingKey: key, product: 'Plex for Apple TV', address: HOME_TEXT, state: 'playing' }];

test("a tap on Play is one order of the box: Plex opened plain, then one link, and the title seen playing in Plex's sessions; the trace names the kind, the form's letter and the settle only", async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://play/'] });
  quick(w, 2000);
  sessionsSay(w, mine());
  assert.deepEqual(w.p.startPlay(id, ITEM), { ok: true, since: w.clock.t });
  assert.deepEqual(w.p.startPlay(id, ITEM), { ok: false, error: 'busy' });
  assert.equal((w.state.get('appletv.job') as Record<string, { what: string }>)[id].what, 'play');
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(tv.launched, ['com.plexapp.plex', linkOf('a')]);
  assert.deepEqual(tv.keys, []);
  const act = boxNamed(w, 'Den Apple TV').act!;
  assert.deepEqual([act.what, act.code], ['play', 'playing']);
  assert.deepEqual(w.state.get('appletv.linkForms'), { [id]: { order: ['a', 'b', 'c', 'd'] } });
  assert.equal(powerOf(w, id)?.state, 'awake');
  const steps = lastOrder(w, id).steps;
  assert.ok(steps.includes('play: a film; link form a'), steps.join('\n'));
  assert.ok(steps.includes('Plex was opened (a cold start): settling 0.1 s before the link'), steps.join('\n'));
  assert.ok(steps.some((l) => /^Plex's sessions: this item playing on this box after \d+ s$/.test(l)), steps.join('\n'));
  for (const l of [...steps, ...w.p.said([]).rest]) assert.ok(!/4242|abcdef01|plex:\/\//.test(l), l);
  await closed(tv);
  await tv.stop();
});

test('one link form per tap, in a rotation kept per box: a form that played stays first, one that did not goes last', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://preplay/', 'plex://server://'] });
  quick(w);
  const form = () => tv.launched[tv.launched.length - 1];
  // a: refused. Plex stays open: choose with the remote; a goes last.
  sessionsSay(w, []);
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([form(), boxNamed(w, 'Den Apple TV').act?.code], [linkOf('a'), 'plex_open_choose']);
  assert.deepEqual(w.state.get('appletv.linkForms'), { [id]: { order: ['b', 'c', 'd', 'a'] } });
  // b: taken, nothing playing: choose with the remote; b goes last.
  w.clock.t += 60_000;
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([form(), boxNamed(w, 'Den Apple TV').act?.code], [linkOf('b'), 'plex_open_choose']);
  assert.deepEqual(w.state.get('appletv.linkForms'), { [id]: { order: ['c', 'd', 'a', 'b'] } });
  // c: this item plays: c stays first, and is used again.
  sessionsSay(w, mine());
  w.clock.t += 60_000;
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual([form(), boxNamed(w, 'Den Apple TV').act?.code], [linkOf('c'), 'playing']);
  assert.deepEqual(w.state.get('appletv.linkForms'), { [id]: { order: ['c', 'd', 'a', 'b'] } });
  w.clock.t += 60_000;
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.equal(form(), linkOf('c'));
  // Every tap sent exactly two launches: Plex plain, then one link.
  assert.equal(tv.launched.length, 8);
  await closed(tv);
  await tv.stop();
});

test('a form that started another item is said so, nothing is sent to stop it, and it goes last', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://play/'] });
  quick(w);
  sessionsSay(w, mine('777'));
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.equal(boxNamed(w, 'Den Apple TV').act?.code, 'other_item');
  assert.deepEqual(tv.keys, [], 'a key was sent to stop it');
  assert.deepEqual(w.state.get('appletv.linkForms'), { [id]: { order: ['b', 'c', 'd', 'a'] } });
  const steps = lastOrder(w, id).steps;
  assert.ok(steps.includes("Plex's sessions: another item playing on this box (keys differ: its key 3 digits, the one sent 4)"), steps.join('\n'));
  for (const l of steps) assert.ok(!/777|4242/.test(l), l);
  await closed(tv);
  await tv.stop();
});

test('nothing playing on the box, a session of this item on another player, or Plex not answering: Plex is open, choose with the remote', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://'] });
  quick(w);
  for (const say of [[], [{ ratingKey: '4242', product: 'Plex for iOS', address: HOME_TEXT, state: 'playing' }], null]) {
    sessionsSay(w, say);
    w.clock.t += 60_000;
    w.p.startPlay(id, ITEM);
    await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
    assert.equal(boxNamed(w, 'Den Apple TV').act?.code, 'plex_open_choose', JSON.stringify(say));
    assert.ok(lastOrder(w, id).steps.some((l) => /^Plex's sessions: nothing playing on this box within \d+ s$/.test(l)));
  }
  await closed(tv);
  await tv.stop();
});

test('Plex opened by CineHarbor on the box in the last ten minutes settles less before the link', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://'] });
  quick(w);
  sessionsSay(w, []);
  assert.deepEqual(w.p.startOrder(id, 'plex'), { ok: true });
  await until('Open Plex to end', () => !boxNamed(w, 'Den Apple TV').acting);
  w.clock.t += 5 * 60_000;
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.ok(lastOrder(w, id).steps.includes('Plex was opened (it was open a short while ago): settling 0 s before the link'), lastOrder(w, id).steps.join('\n'));
  w.clock.t += 11 * 60_000;
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.ok(lastOrder(w, id).steps.includes('Plex was opened (a cold start): settling 0.1 s before the link'));
  await closed(tv);
  await tv.stop();
});

test('a play cut by a restart is closed as cut and never sent again; Play needs Plex\'s id from an asking and a paired box', async () => {
  const { tv, w, id } = await readyDen({ power: 3, sessionSlowMs: 300, opensLinks: ['plex://play/'] });
  (w.inner as unknown as { playBy: string }).playBy = 'link';
  sessionsSay(w, []);
  w.p.startPlay(id, ITEM);
  await until('connected', () => tv.open === 1);
  w.p.stop();
  await until('closed', () => tv.open === 0);
  const launched = tv.launched.length;
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  assert.equal(again.p.list().boxes.find((b) => b.id === id)?.act?.code, 'cut');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(tv.launched.length, launched);
  assert.deepEqual(again.p.startPlay('0123456789ab', ITEM), { ok: false, error: 'not_paired' });
  assert.deepEqual(again.p.startPlay(id, { ...ITEM, ratingKey: 'x1' }), { ok: false, error: 'bad_item' });
  again.state.set('appletv.asked', {});
  assert.deepEqual(again.p.startPlay(id, ITEM), { ok: false, error: 'ask_first' });
  await tv.stop();
});

test('the Play route answers at once: the item as Plex knows it, a title Plex does not have, a box that is busy', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://play/'], sessionSlowMs: 50 });
  quick(w, 100);
  sessionsSay(w, []);
  const app = Fastify();
  const asked: unknown[] = [];
  await app.register(appleTvRoutes, { pairing: w.p, item: async (b: unknown) => (asked.push(b), (b as { key?: string }).key === '4242' ? ITEM : { error: 'not_in_plex' }) });
  const r = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/play`, payload: { key: '4242' } });
  assert.deepEqual([r.statusCode, r.json()], [200, { ok: true, since: w.clock.t }]);
  const busy = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/play`, payload: { key: '4242' } });
  assert.deepEqual([busy.statusCode, busy.json().error], [409, 'busy']);
  const none = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/play`, payload: { key: '7' } });
  assert.deepEqual([none.statusCode, none.json()], [404, { ok: false, error: 'not_in_plex' }]);
  assert.deepEqual(asked[0], { key: '4242' });
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  await app.close();
  await closed(tv);
  await tv.stop();
});

// --- the check of appletv-8 (Y-1, Y-4) -------------------------------------------------------------------------------------
test("a power learnt from a Plex session never keeps the page's read away: the box is read when the card is shown", async () => {
  const { tv, w, id } = await readyDen({ power: 1 });
  await closed(tv);
  w.clock.t += 2 * 60_000;
  w.p.notePlaying(id);
  assert.equal(powerOf(w, id)?.source, 'plex');
  const c0 = tv.connections;
  await w.p.readPowers();
  await closed(tv);
  assert.equal(tv.connections - c0, 1, 'the box was not read');
  assert.deepEqual(powerOf(w, id), { state: 'asleep', at: w.clock.t, source: 'read' });
  await tv.stop();
});


test('a play cut by a restart is recorded as a cut order of Play, not as an asking', async () => {
  const { tv, w, id } = await readyDen({ power: 3, sessionSlowMs: 300, opensLinks: ['plex://play/'] });
  (w.inner as unknown as { playBy: string }).playBy = 'link';
  sessionsSay(w, []);
  const asked = (w.state.get('appletv.asks') as Record<string, { end: string }>)[id].end;
  w.p.startPlay(id, ITEM);
  await until('connected', () => tv.open === 1);
  w.p.stop();
  await until('closed', () => tv.open === 0);
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  const acts = again.state.get('appletv.acts') as Record<string, { what: string; code: string }>;
  assert.deepEqual([acts[id].what, acts[id].code], ['play', 'cut']);
  assert.equal((again.state.get('appletv.asks') as Record<string, { end: string }>)[id].end, asked, 'the cut play was recorded as an asking');
  assert.equal((again.state.get('appletv.ordersByKind') as Record<string, Record<string, { code: string }>>)[id].play.code, 'cut');
  await tv.stop();
});

// --- every play's trace (the first real tries, Nov 17, 14:04) --------------------------------------------------------------
test('every play keeps its own trace, the last five per box, each saying the link form and whether the item and server are this Plex server\'s (yes or no, lengths only)', async () => {
  const { tv, w, id } = await readyDen({ power: 3, opensLinks: ['plex://play/'] });
  quick(w, 60);
  sessionsSay(w, []);
  const item = { ...ITEM, checks: { keyHere: true, keyLength: 4, serverHere: false, serverLength: 16 } };
  for (let n = 0; n < 6; n++) {
    w.clock.t += 60_000;
    assert.equal(w.p.startPlay(id, item).ok, true);
    await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  }
  const plays = (w.state.get('appletv.plays') as Record<string, { at: number; code: string; steps: string[] }[]>)[id];
  assert.equal(plays.length, 5, 'not the last five');
  assert.ok(plays.every((p, i) => i === 0 || p.at > plays[i - 1].at), 'not newest last');
  for (const p of plays) assert.ok(p.steps.includes("the key sent is an item of this Plex server: yes (4 digits) · the server id sent is this server's: no (16 letters)"), p.steps.join('\n'));
  const rest = w.p.said([]).rest;
  const head = rest.filter((l) => l.startsWith('A play order to a paired box that did not answer this look ('));
  assert.equal(head.length, 5, rest.join('\n'));
  for (const l of rest) assert.ok(!/4242|abcdef01/.test(l), l);
  // Forget takes them with the rest.
  w.p.forget(id);
  assert.equal((w.state.get('appletv.plays') as Record<string, unknown>)[id], undefined);
  await closed(tv);
  await tv.stop();
});


test('playing directly wakes a box first only when Core does not know it is awake', async () => {
  const tv = await standIn();
  const w = world([]);
  w.net = [den(tv)];
  const id = await pairDen(w, tv);
  // Awake by a reading a minute old: no wake is sent, no order is started.
  w.state.set('appletv.power', { [id]: { state: 'awake', at: w.clock.t - 60_000, source: 'read' } });
  const keys = tv.keys.length;
  const conns = tv.connections;
  assert.equal(await w.p.wakeForAirPlay(id), 'awake');
  assert.equal(tv.keys.length, keys, 'no wake key to a box Core knows is awake');
  assert.equal(tv.connections, conns, 'not even a connection');
  // Asleep, or a reading too old to trust: the wake order runs first.
  w.state.set('appletv.power', { [id]: { state: 'awake', at: w.clock.t - 10 * 60_000, source: 'read' } });
  await w.p.wakeForAirPlay(id);
  assert.ok(tv.keys.length > keys, 'an old reading is not trusted: the box is woken');
  const after1 = tv.keys.length;
  w.state.set('appletv.power', { [id]: { state: 'asleep', at: w.clock.t, source: 'read' } });
  await w.p.wakeForAirPlay(id);
  assert.ok(tv.keys.length > after1, 'an asleep box is woken');
  await tv.stop();
});

test("the list of devices at home finds an Apple TV's card row by its address, only when one box is there", async () => {
  const w = world([
    { name: 'Den Apple TV', host: 'Den-Apple-TV', port: 1, psi: DEN_PSI, ip: [10, 0, 0, 7] },
    { name: 'Study Apple TV', host: 'Study-Apple-TV', port: 1, psi: STUDY_PSI, ip: [10, 0, 0, 8] },
  ]);
  await w.p.look();
  const den = boxNamed(w, 'Den Apple TV').id;
  assert.equal(w.p.rowIdAt([[10, 0, 0, 7].join('.')]), den);
  assert.equal(w.p.rowIdAt([[10, 0, 0, 9].join('.')]), null);
  // Two boxes at the addresses given: neither is taken.
  assert.equal(w.p.rowIdAt([[10, 0, 0, 7].join('.'), [10, 0, 0, 8].join('.')]), null);
});

// --- play by Plex's own Search (atv-search-1) -------------------------------------------------------------------------
/** The pairing set up for Search: short waits, the title as Plex knows it (made up), and Plex's sessions. */
function bySearch(w: World, title: { title: string; show: string | null; resume: boolean } | null = { title: 'Made Up Film', show: null, resume: false }) {
  Object.assign(w.inner.limits, { playSettleColdMs: 30, playSettleWarmMs: 10, watchEveryMs: 20 });
  (w.inner as unknown as { searchWaits: object }).searchWaits = { keyGapMs: 5, fieldTries: 3, fieldGapMs: 10, textCheckMs: 5, rowGapMs: 2, resultsMs: 10, resultFocusMs: 5, pageMs: 10, resumeMs: 10, verifyMs: 400, stopCheckMs: 150 };
  (w.inner as unknown as { itemTitle: unknown }).itemTitle = async () => title;
}
/** Back out of Plex's screens and Plex opened again at its root: the start of every play by Search (atv-busy). */
const CLEAN = ['menu', 'menu', 'menu', 'menu', 'menu', 'menu'];
/** Plex's sessions as the stand-in box shows them: its player, or this title once its page started it. */
const onBox = (tv: StandInAppleTv) => {
  const p = tv.player();
  return p ? [{ ratingKey: p.key, product: 'Plex for Apple TV', address: HOME_TEXT, state: p.state }] : tv.started.length ? mine() : [];
};
/** Plex's sessions as a function of the keys the box got so far (a player that starts when Play is pressed). */
const sessionsBy = (w: World, f: () => { ratingKey: string; product?: string; address?: string; state?: string }[]) => ((w.inner as unknown as { plexSessions: unknown }).plexSessions = async () => f());
/** The taps the box got, by name (each tap: down and up). */
const taps = (tv: StandInAppleTv) => tv.keys.filter((k) => k._hBtS === 2).map((k) => (({ 1: 'up', 2: 'down', 3: 'left', 4: 'right', 5: 'menu', 6: 'select', 7: 'home', 13: 'wake', 14: 'play_pause' }) as Record<number, string>)[k._hidC as number] ?? String(k._hidC));
async function playEnds(w: World, id: string, item: Parameters<AppleTvPairing['startPlay']>[1] = ITEM) {
  assert.equal(w.p.startPlay(id, item).ok, true);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  return { code: boxNamed(w, 'Den Apple TV').act?.code, steps: lastOrder(w, id).steps };
}

test("Play goes by Plex's own Search: Plex opened plain, Up and Select to Search, the title typed into its field, the first result, Play, and the right title seen playing; the trace never names the title", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  // Nothing plays before; the film plays once Play was pressed.
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual(tv.launched, ['com.plexapp.plex', 'com.plexapp.plex'], 'Plex plain, then again at its root, and no link');
  assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select', 'down', 'down', 'left', 'left', 'left', 'select', 'play_pause']);
  assert.deepEqual([tv.typed, tv.cleared, tv.wrongSession], [['Made Up Film'], 1, 0]);
  for (const l of ['search: search opened', 'search: text sent (12 letters)', 'search: picked the first result', 'search: play sent (it started at once)', 'search: verified: the right title']) assert.ok(steps.includes(l), `${l}\n${steps.join('\n')}`);
  for (const l of steps) assert.ok(!/Made Up|4242|abcdef01/.test(l), l);
  // Every try keeps how far it went, in fixed words.
  const plays = (w.state.get('appletv.plays') as Record<string, { reached?: string[] }[]>)[id];
  assert.deepEqual(plays.at(-1)?.reached, ['launched', 'Plex opened again at its home', 'search opened', 'text sent (12 letters)', 'picked the first result', 'play sent (it started at once)', 'verified: the right title']);
  await closed(tv);
  await tv.stop();
});

// --- atv-search-3: the owner's photo on 0.9.281: below the letter row a row of filter chips, then the results in two columns
test("the first result is the top one of the left column: Down past the filter chips to the results, Left to the edge, a moment, then Select; never a chip", async () => {
  for (const column of [0, 1] as const) {
    // The focus may land in either column when Down reaches the results (under the letter it left the row from).
    const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', resultsColumn: column });
    bySearch(w);
    sessionsBy(w, () => (!tv.started.length ? [] : tv.opened[0] === 'result 1 in the left column' ? mine() : mine('777')));
    const { code, steps } = await playEnds(w, id);
    assert.deepEqual(tv.opened, ['result 1 in the left column'], `landing in column ${column}`);
    assert.equal(code, 'playing');
    assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select', 'down', 'down', 'left', 'left', 'left', 'select', 'play_pause']);
    // Each key is traced by its fixed name only.
    for (const k of ['down', 'left', 'select']) assert.ok(steps.some((l) => l.startsWith(`_hidC (${k}, up)`)), k);
    for (const l of steps) assert.ok(!/Made Up/.test(l), l);
    await closed(tv);
    await tv.stop();
  }
});

// --- the owner's photo on 0.9.283: the film's page opened, the focus on its description; Select opened the description panel
test("on the title's page the remote's Play/Pause starts it: Select is never pressed at the page's own focus (its description)", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual([tv.started, tv.onPage], [['Play/Pause'], []]);
  assert.deepEqual(taps(tv).slice(-2), ['select', 'play_pause'], 'the result opened, then Play/Pause');
  assert.ok(steps.some((l) => l.startsWith('_hidC (play_pause, up)')), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test("Plex's question Resume / from the beginning is answered only when nothing plays after Play: never guessed, never a key into a player", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  const TO_PAGE = [...CLEAN, 'up', 'select', 'down', 'down', 'left', 'left', 'left', 'select'];
  // Core thinks Plex keeps a position, but Plex starts the film on Play (another profile, or its own rule).
  bySearch(w, { title: 'Made Up Film', show: null, resume: true });
  sessionsBy(w, () => onBox(tv));
  assert.equal((await playEnds(w, id)).code, 'playing');
  assert.deepEqual(taps(tv), [...TO_PAGE, 'play_pause'], 'nothing after Play: the film plays');
  // Core thinks there is none, but Plex asks: nothing plays after Play, so the question is answered (Resume)...
  tv.freshPlex({ asksResume: true });
  bySearch(w, { title: 'Made Up Film', show: null, resume: false });
  w.clock.t += 60_000;
  assert.equal((await playEnds(w, id)).code, 'playing');
  assert.deepEqual([taps(tv), tv.started], [[...TO_PAGE, 'play_pause', 'select'], ['resume']]);
  // ...or from the beginning when the sheet says From the start.
  tv.freshPlex();
  w.clock.t += 60_000;
  assert.equal((await playEnds(w, id, { ...ITEM, fromStart: true })).code, 'playing');
  assert.deepEqual([taps(tv), tv.started], [[...TO_PAGE, 'play_pause', 'down', 'select'], ['from the beginning']]);
  await closed(tv);
  await tv.stop();
});

test('something already playing on the box stops the search before any key: never a key into a player', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  sessionsSay(w, mine('777'));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'box_playing');
  assert.deepEqual(taps(tv), []);
  assert.ok(steps.includes('search: another title is playing on this box: nothing is pressed'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

// --- atv-busy: the owner's report on 0.9.283: another film paused in Plex on the box, and Play refused with no way on
test('another title paused on the box ends the order before any key, with "Stop it and play" to offer', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '777', state: 'paused' } });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'box_playing');
  assert.deepEqual([taps(tv), tv.player()], [[], { key: '777', state: 'paused' }]);
  assert.ok(steps.includes('search: another title is paused on this box: nothing is pressed'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test('"Stop it and play": Back closes the player, Plex\'s sessions say it stopped, then a clean Plex and the search; traced in fixed words', async () => {
  for (const state of ['paused', 'playing'] as const) {
    const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '777', state } });
    bySearch(w);
    sessionsBy(w, () => onBox(tv));
    const { code, steps } = await playEnds(w, id, { ...ITEM, takeOver: 'stop' });
    assert.equal(code, 'playing', state);
    assert.deepEqual([tv.player(), tv.started, tv.stray], [null, ['Play/Pause'], []]);
    assert.deepEqual(taps(tv).slice(0, 9), ['menu', ...CLEAN, 'up', 'select']);
    assert.ok(steps.includes('search: what was on the box was stopped'), steps.join('\n'));
    for (const l of steps) assert.ok(!/777|Made Up/.test(l), l);
    await closed(tv);
    await tv.stop();
  }
});

test('a player that Back does not close is tried twice, then the order ends as not stopped: nothing more is pressed', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '777', state: 'playing' }, playerStays: true });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code } = await playEnds(w, id, { ...ITEM, takeOver: 'stop' });
  assert.equal(code, 'not_stopped');
  assert.deepEqual(taps(tv), ['menu', 'menu']);
  await closed(tv);
  await tv.stop();
});

test('this title paused on the box: the order offers "Continue", and Continue presses Play/Pause only', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '4242', state: 'paused' } });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  assert.equal((await playEnds(w, id)).code, 'box_paused_same');
  assert.deepEqual(taps(tv), []);
  const { code, steps } = await playEnds(w, id, { ...ITEM, takeOver: 'continue' });
  assert.equal(code, 'playing', steps.join('\n'));
  assert.deepEqual([taps(tv), tv.player()], [['play_pause'], { key: '4242', state: 'playing' }], steps.join('\n'));
  assert.ok(steps.includes('search: continued: the right title plays'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test('this title already playing on the box: nothing is pressed, and it is said as playing', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '4242', state: 'playing' } });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code } = await playEnds(w, id, { ...ITEM, takeOver: 'stop' });
  assert.equal(code, 'playing');
  assert.deepEqual(taps(tv), []);
  await closed(tv);
  await tv.stop();
});

test("Plex left deep in its screens: Back out of them and out of Plex, Plex opened again at its root, then the search; no Select lands anywhere else", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', plexDepth: 4 });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual([tv.launched, tv.stray, tv.started], [['com.plexapp.plex', 'com.plexapp.plex'], [], ['Play/Pause']]);
  assert.ok(steps.includes('search: Plex opened again at its home'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test("Plex not opened again after the Backs: the TV's home is in front, and nothing more is pressed", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', relaunchRefused: true });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code } = await playEnds(w, id);
  assert.equal(code, 'plex_not_reopened');
  assert.deepEqual([taps(tv), tv.stray], [CLEAN, []]);
  await closed(tv);
  await tv.stop();
});

test('a search left in the field is cleared first: the field shows the title alone', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', fieldOld: 'an old made up search' });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.equal(tv.fieldText, 'Made Up Film');
  assert.ok(steps.includes('search: the field shows the title alone'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test('a field that keeps old text beside the title is cleared and sent once more, then nothing more is pressed', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', fieldOld: 'old', clearIgnored: true });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'search_not_open');
  assert.equal(tv.typed.length, 2);
  assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select']);
  assert.ok(steps.includes('search: the field still shows other text than the title (27 letters): nothing more is sent'), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test("a title of digits only goes into Plex's own field as it is: the letter row's limit is not applied there", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w, { title: '1984', show: null, resume: false });
  sessionsBy(w, () => onBox(tv));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual([tv.typed, tv.rowTyped], [['1984'], '']);
  assert.ok(!steps.some((l) => l.includes('letter row')), steps.join('\n'));
  await closed(tv);
  await tv.stop();
});

test("text goes only into Plex's own field, never a secure one or another app's: else nothing is typed", async () => {
  for (const script of [{ fieldApp: 'com.example.other' }, { fieldSecure: true }]) {
    const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', ...script });
    bySearch(w);
    sessionsSay(w, []);
    const { code, steps } = await playEnds(w, id);
    assert.equal(code, 'search_not_open', JSON.stringify(script));
    assert.deepEqual(tv.typed, []);
    assert.ok(steps.some((l) => /^search: the focused field is (not Plex's|a secure field): nothing is typed$/.test(l)), steps.join('\n'));
    await closed(tv);
    await tv.stop();
  }
});

test('no key is pressed once the play is no longer live (Core stopping meanwhile)', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  sessionsSay(w, []);
  // The job is let go (as Core stopping does) right after the first key, while the connection stays open.
  const job = () => (w.inner as unknown as { asks: Map<string, { off: boolean }> }).asks.get(id);
  const watch = setInterval(() => {
    if (taps(tv).length >= 1 && job()) job()!.off = true;
  }, 1);
  w.p.startPlay(id, ITEM);
  await until('the play to end', () => !boxNamed(w, 'Den Apple TV').acting);
  clearInterval(watch);
  assert.ok(taps(tv).length <= 2, `keys after the job ended: ${taps(tv).join(',')}`);
  await tv.stop();
});

test("Plex's search field that does not open is tried once more from a clean Plex, then said so, and nothing more is typed or pressed", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'never' });
  bySearch(w);
  sessionsSay(w, []);
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'search_not_open');
  // Item 4: once more by itself, never a third time.
  assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select', ...CLEAN, 'up', 'select']);
  assert.ok(steps.includes("search: Plex's search field did not open: trying once more from a clean Plex"), steps.join('\n'));
  assert.deepEqual(tv.typed, []);
  assert.ok(steps.includes('no text field has the focus (try 3)'), steps.join('\n'));
  assert.ok(boxNamed(w, 'Den Apple TV').act, 'the card says how it ended');
  await closed(tv);
  await tv.stop();
});

test('another title started by Plex is stopped with Back and said so; one that does not stop is said as still playing', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  // Another item until Back is pressed, then nothing.
  const backAfterPlay = () => taps(tv).slice(taps(tv).indexOf('play_pause')).includes('menu');
  sessionsBy(w, () => (tv.started.length && !backAfterPlay() ? mine('777') : []));
  const first = await playEnds(w, id);
  assert.equal(first.code, 'other_item_stopped');
  assert.deepEqual(taps(tv).slice(-1), ['menu']);
  assert.ok(first.steps.includes('search: the other title was stopped'), first.steps.join('\n'));
  for (const l of first.steps) assert.ok(!/777/.test(l), l);
  tv.freshPlex();
  sessionsBy(w, () => (tv.started.length ? mine('777') : []));
  w.clock.t += 60_000;
  const second = await playEnds(w, id);
  assert.equal(second.code, 'other_item');
  assert.ok(second.steps.includes('search: the other title still plays'));
  await closed(tv);
  await tv.stop();
});

test('nothing seen playing within the time leaves the box as it is; a title seen late is still the right one', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  sessionsSay(w, []);
  const none = await playEnds(w, id);
  assert.equal(none.code, 'search_none');
  assert.deepEqual(taps(tv).slice(CLEAN.length).includes('menu'), false, 'nothing is pressed to undo');
  // Plex's sessions show it only at the third reading.
  let reads = 0;
  (w.inner as unknown as { plexSessions: unknown }).plexSessions = async () => (++reads >= 3 ? mine() : []);
  w.clock.t += 60_000;
  assert.equal((await playEnds(w, id)).code, 'playing');
  await closed(tv);
  await tv.stop();
});

test("an episode opens its show's page by Search and stops there: the episode is chosen with the remote", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w, { title: 'Made Up Episode', show: 'Made Up Show', resume: false });
  sessionsSay(w, []);
  const { code } = await playEnds(w, id, { ...ITEM, kind: 'episode' });
  assert.equal(code, 'show_open');
  assert.deepEqual(tv.typed, ['Made Up Show'], "the show's title, not the episode's");
  assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select', 'down', 'down', 'left', 'left', 'left', 'select']);
  await closed(tv);
  await tv.stop();
});

test("a title Plex does not name is not searched for: nothing is opened", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w, null);
  sessionsSay(w, []);
  const { code } = await playEnds(w, id);
  assert.equal(code, 'no_title');
  assert.deepEqual([tv.launched, taps(tv)], [[], []]);
  await closed(tv);
  await tv.stop();
});

test('a play by Search cut by a restart is closed as cut and never sent again', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', sessionSlowMs: 200 });
  bySearch(w);
  sessionsSay(w, []);
  w.p.startPlay(id, ITEM);
  await until('connected', () => tv.open === 1);
  w.p.stop();
  await until('closed', () => tv.open === 0);
  const sent = tv.asked.length;
  const again = world([den(tv)], { state: w.state, secrets: w.secrets });
  assert.equal(again.p.list().boxes.find((b) => b.id === id)?.act?.code, 'cut');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(tv.asked.length, sent);
  await tv.stop();
});

test("the report says each play by Search in fixed words: how it ended, how far it went and how long it took; never the title", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'never' });
  bySearch(w);
  sessionsSay(w, []);
  await playEnds(w, id);
  const lines = w.p.said([]).rest.join('\n');
  assert.match(lines, /A play order to a paired box that did not answer this look .*ended: the search field of plex did not open; took \d+ s; reached: launched/);
  assert.ok(!/Made Up/.test(lines));
  await closed(tv);
  await tv.stop();
});

test("the Apple TV card's Wake, Open Plex and Play walk the path to the screen first; a walk that fails does not stop them", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  const walked: string[] = [];
  (w.inner as unknown as { pathSet: unknown }).pathSet = () => true;
  (w.inner as unknown as { walkPath: unknown }).walkPath = async (box: string) => {
    walked.push(`walk ${box} (connections so far ${tv.connections})`);
    throw new Error('the TV did not answer');
  };
  const before = tv.connections;
  assert.deepEqual(w.p.startOrder(id, 'wake'), { ok: true });
  await until('the order to end', () => !boxNamed(w, 'Den Apple TV').acting);
  assert.deepEqual(walked, [`walk ${id} (connections so far ${before})`], 'walked before the box was reached');
  assert.equal(boxNamed(w, 'Den Apple TV').act?.code, 'done');
  // An asking is no order: no walk.
  w.p.startAsk(id);
  await until('the asking to end', () => !boxNamed(w, 'Den Apple TV').asking);
  assert.equal(walked.length, 1);
  await closed(tv);
  await tv.stop();
});

// --- atv-search-2: the owner's box (AppleTV11,1, tvOS 27.2) opened Plex's search and named no app in its field ----------
test("a field that names no app is typed into when this very order opened Plex; the trace says the archive's key names, never a value", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', fieldApp: null });
  bySearch(w);
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual(tv.typed, ['Made Up Film']);
  const keysLine = steps.find((l) => l.startsWith("the field's archive: keys "));
  assert.ok(keysLine, steps.join('\n'));
  for (const k of ['sessionUUID', 'documentTraits', 'contextBeforeInput', 'secureTextEntry']) assert.ok(keysLine!.includes(k), k);
  assert.ok(steps.includes("search: the field names no app; Plex was opened by this order: typing into it"), steps.join('\n'));
  for (const l of steps) assert.ok(!/Made Up/.test(l), l);
  await closed(tv);
  await tv.stop();
});

test("a field that takes the text and shows none: Plex's own letter row is typed with the remote, letters and spaces only, 30 at most", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', textIgnored: true });
  bySearch(w, { title: 'Amélie: 2 Ways!', show: null, resume: false });
  sessionsBy(w, () => (tv.rowTyped.length && taps(tv).includes('down') ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  // SPACE is one Left of "a"; accents, punctuation and digits (behind the row's "123" key) are left out and counted.
  assert.equal(tv.rowTyped, 'amlie  ways');
  assert.ok(steps.includes('search: the field shows nothing of the text: typing with the letter row instead'), steps.join('\n'));
  assert.ok(steps.includes('search: letter row: 11 letters typed, 4 left out; 0 taps not answered, 0 refused'), steps.join('\n'));
  const plays = (w.state.get('appletv.plays') as Record<string, { reached?: string[] }[]>)[id];
  assert.ok(plays.at(-1)?.reached?.includes('letters typed on the row (11)'), JSON.stringify(plays.at(-1)?.reached));
  await closed(tv);
  await tv.stop();
});

test("taps of the letter row the box acts on but does not answer are not traced one by one: one sum for the typing, nothing that spells the title", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', textIgnored: true, quietTo: ['_hidC'] });
  w.inner.limits.askStepMs = 40;
  bySearch(w, { title: 'Bad Cab', show: null, resume: false });
  sessionsBy(w, () => []);
  const { steps } = await playEnds(w, id);
  // The box did act on every tap: the title is on its field.
  assert.equal(tv.rowTyped, 'bad cab');
  const from = steps.indexOf('search: the field shows nothing of the text: typing with the letter row instead');
  const sum = steps.findIndex((l) => l.startsWith('search: letter row: '));
  assert.ok(from >= 0 && sum > from, steps.join('\n'));
  // Between the start of the typing and its sum: not one line of a tap, so nothing spells the title.
  assert.deepEqual(steps.slice(from + 1, sum), []);
  // (Left after the typing, to the first result, is a fixed key and is traced: not a letter of the title.)
  for (const l of steps) assert.ok(!/letter row\)/.test(l), l);
  assert.match(steps[sum], /^search: letter row: 7 letters typed, 0 left out; \d+ taps not answered, 0 refused$/);
  await closed(tv);
  await tv.stop();
});

test('a title with no letter the row can type (digits only, or Hebrew) ends before a result is picked: nothing is played', async () => {
  for (const title of ['1984 2049', 'סרט בדוי']) {
    const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', textIgnored: true });
    bySearch(w, { title, show: null, resume: false });
    sessionsBy(w, () => []);
    const { code, steps } = await playEnds(w, id);
    assert.equal(code, 'not_typed', title);
    // Up and Select to the search, and nothing more: no Down to a result, no Play, no Back.
    assert.deepEqual(taps(tv), [...CLEAN, 'up', 'select'], title);
    assert.equal(tv.rowTyped, '');
    assert.ok(steps.includes('search: letter row: 0 letters typed, ' + [...title].length + ' left out; 0 taps not answered, 0 refused'), steps.join('\n'));
    assert.ok(steps.includes('search: nothing of the title could be typed: no result is picked'), steps.join('\n'));
    const plays = (w.state.get('appletv.plays') as Record<string, { reached?: string[] }[]>)[id];
    assert.ok(!plays.at(-1)?.reached?.includes('picked the first result'), JSON.stringify(plays.at(-1)?.reached));
    assert.match(w.p.said([]).rest.join('\n'), /ended: no letter of the title could be typed/);
    await closed(tv);
    await tv.stop();
  }
});

test('a long title is typed on the letter row up to 30 letters', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', textIgnored: true });
  bySearch(w, { title: 'abcdefghijklmnopqrstuvwxyz abcdefghij', show: null, resume: false });
  sessionsBy(w, () => (taps(tv).includes('down') ? mine() : []));
  await playEnds(w, id);
  assert.equal(tv.rowTyped, 'abcdefghijklmnopqrstuvwxyz abc');
  await closed(tv);
  await tv.stop();
});

// --- the self-test of the ways to watch (tv/selftest.ts): Plex on the Apple TV by its Search, end to end --------------
test("the self-test's way \"Plex on the Apple TV\" end to end: the film found by Plex's Search and seen playing, paused and played again with the remote's Play/Pause, stopped with its Back; Plex kept the place; no jump offered", async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  // Plex for Apple TV on the box, as Plex's sessions list it: it plays once the search's Play was pressed (its first
  // Play/Pause), the remote's Play/Pause then pauses and plays it, its Back stops it there and Plex keeps the place.
  const mark: PlexMark = { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 };
  const app = { on: false, rate: 0, pos: 0, at: Date.now(), seen: 0, started: -1 };
  const here = () => app.pos + (app.rate * (Date.now() - app.at) * 100) / 1000;
  const look = () => {
    const all = taps(tv);
    for (; app.seen < all.length; app.seen++) {
      const k = all[app.seen];
      if (!app.on && app.started < 0 && k === 'play_pause') Object.assign(app, { on: true, rate: 1, pos: mark.viewOffsetMs / 1000, at: Date.now(), started: app.seen });
      else if (app.on && k === 'play_pause') Object.assign(app, { pos: here(), rate: app.rate ? 0 : 1, at: Date.now() });
      else if (app.on && k === 'menu') {
        mark.viewOffsetMs = Math.round(here() * 1000);
        app.on = false;
      }
    }
    return app.on ? [{ ratingKey: '4242', product: 'Plex for Apple TV', address: HOME_TEXT, state: app.rate ? 'playing' : 'paused', viewOffsetMs: Math.round(here() * 1000) }] : [];
  };
  sessionsBy(w, look);
  const ways: WaysDeps = {
    tvs: () => [],
    paths: () => ({}),
    castTvs: () => [],
    cast: () => null,
    airplay: () => null,
    pairing: () => w.p as never,
    sessions: async () => look(),
    serverId: async () => 'abcdef0123456789',
    lg: { look: async () => ({ power: 'on', app: null }), muted: async () => null, setMute: async () => false, putBack: async () => true, play: async () => {}, control: async () => {}, timeline: async () => null },
  };
  const screens = selfTestScreens(ways);
  assert.deepEqual(screens.map((x) => ({ id: x.id, noPath: x.noPath, ways: x.ways.map((y) => y.way) })), [{ id: `atv-${id}`, noPath: true, ways: ['atv_plex'] }], 'a box with no path is its own screen');
  const t = new SelfTest({
    state: { get: <T>(k: string) => (w.state.has(k) ? (JSON.parse(JSON.stringify(w.state.get(k))) as T) : null), set: (k, v) => void w.state.set(k, JSON.parse(JSON.stringify(v ?? null))) },
    screens: () => screens,
    driver: (x) => selfTestDriver(ways, x),
    plex: {
      mark: async () => ({ ...mark }),
      sessions: async () => look(),
      setOffset: async (_k, ms) => ((mark.viewOffsetMs = ms), true),
      unwatched: async () => (Object.assign(mark, { viewOffsetMs: 0, viewCount: 0 }), true),
      films: async () => [{ key: '4242', title: 'Made Up Film', minutes: 30, fresh: true }],
    },
    watching: () => false,
  });
  Object.assign(t.limits, { advanceMs: 100, pollMs: 10, controlMs: 4000, plexMs: 3000, stopMs: 3000, startMs: 15_000, atvStartMs: 15_000, wayMs: 40_000, atvWayMs: 40_000, prepareMs: 1000, restoreMs: 1000, lateMs: 300, lateEveryMs: 20 });
  assert.equal((await t.start(`atv-${id}`)).ok, true);
  await until('the self-test to end', () => !t.isRunning(), 30_000);
  const way = t.last()!.results[0];
  assert.ok(wayWorked(way), JSON.stringify(way.steps));
  assert.deepEqual(way.steps.find((x) => x.step === 'start'), { step: 'start', verdict: 'ok', why: 'by_plex_only', said: 'playing' });
  assert.equal(way.steps.find((x) => x.step === 'seek')?.verdict, 'not_offered');
  assert.deepEqual(taps(tv).slice(app.started + 1), ['play_pause', 'play_pause', 'menu'], 'after Play: Play/Pause twice, then Back');
  assert.deepEqual(mark, { viewOffsetMs: 0, viewCount: 0, durationMs: 1_800_000 });
  await closed(tv);
  await tv.stop();
});

// --- item 4: the screen saver on a cold start, and one more try by itself ----------------------------------------------
test('the screen saver up when Plex is opened again is taken away with Back, Plex opened again, and the first try plays', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', saverAtLaunch: 2 });
  bySearch(w);
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing', steps.join('\n'));
  assert.deepEqual(tv.saverKeys, [5], 'Back took the screen saver away');
  assert.deepEqual(tv.launched, ['com.plexapp.plex', 'com.plexapp.plex', 'com.plexapp.plex'], 'Plex opened again after it');
  assert.deepEqual(tv.stray, []);
  assert.ok(steps.includes('search: the box shows its screen saver: Back dismisses it, then Plex is opened again (1)'), steps.join('\n'));
  assert.ok(!steps.includes("search: Plex's search field did not open: trying once more from a clean Plex"));
  await tv.stop();
});

test('a screen saver that comes back at every opening of Plex ends the play after two dismissals: no key reaches anything else', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', saverAlways: true });
  bySearch(w);
  sessionsSay(w, []);
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'search_not_open');
  assert.deepEqual(taps(tv), [...CLEAN, 'menu', 'menu'], 'Back twice for the screen saver, then nothing');
  assert.deepEqual([tv.stray, tv.typed], [[], []]);
  assert.ok(steps.includes('search: the screen saver is still up: nothing more is pressed'), steps.join('\n'));
  await tv.stop();
});

test('a search field that opens only at the second try is used then: the title plays', async () => {
  // The field takes the focus only once sixteen taps came: Up and Select of the second clean Plex.
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', fieldAfterTaps: 16 });
  bySearch(w);
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing', steps.join('\n'));
  assert.deepEqual(tv.typed, ['Made Up Film']);
  await tv.stop();
});

// --- item 1: a new title chosen from the watch sheet ends what plays on the box by itself ------------------------------
test('"replace" (a new title chosen) stops another title on the box and plays this one; this title paused is continued', async () => {
  for (const state of ['paused', 'playing'] as const) {
    const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '777', state } });
    bySearch(w);
    sessionsBy(w, () => onBox(tv));
    const { code, steps } = await playEnds(w, id, { ...ITEM, takeOver: 'replace' });
    assert.equal(code, 'playing', `${state}\n${steps.join('\n')}`);
    assert.ok(steps.includes('search: what was on the box was stopped'), steps.join('\n'));
    await closed(tv);
    await tv.stop();
  }
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys', player: { key: '4242', state: 'paused' } });
  bySearch(w);
  sessionsBy(w, () => onBox(tv));
  const { code } = await playEnds(w, id, { ...ITEM, takeOver: 'replace' });
  assert.equal(code, 'playing');
  assert.deepEqual(taps(tv), ['play_pause'], 'continued, not started again');
  await closed(tv);
  await tv.stop();
});

test('a film playing straight on the box (AirPlay) is stopped before Plex is opened for a new title, and said in the trace', async () => {
  const { tv, w, id } = await readyDen({ power: 3, textField: 'after_keys' });
  bySearch(w);
  sessionsBy(w, () => (tv.started.length ? mine() : []));
  const order: string[] = [];
  (w.p as unknown as { d: { endOther: unknown } }).d.endOther = async (box: string) => (order.push(`ended ${box === id ? 'this box' : 'another'} at ${tv.launched.length} launches`), 'the film playing straight on this box was stopped first');
  const { code, steps } = await playEnds(w, id);
  assert.equal(code, 'playing');
  assert.deepEqual(order, ['ended this box at 0 launches'], steps.join('\n'));
  await tv.stop();
});

// --- item 13: the Apple TV remote for a film sent straight to it by AirPlay ---------------------------------------------
test("the remote from the mini player for a film sent straight to a box by AirPlay: that very box while the film goes on, no Plex player asked; any other box or no film is refused", async () => {
  const { tv, w, id } = await readyDen({ power: 3 });
  let airOn = true;
  (w.p as unknown as { d: { airplayOn: unknown } }).d.airplayOn = (box: string) => airOn && box === id;
  const asked: string[] = [];
  const app = Fastify();
  await app.register(appleTvRoutes, { pairing: w.p, player: async (p: string) => (asked.push(p), null) });
  const open = (player: string) => app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/open`, payload: { player } });
  const r = await open(`air:${id}`);
  assert.deepEqual([r.statusCode, r.json()], [200, { ok: true }]);
  assert.deepEqual(asked, [], 'Plex was asked for a player that is not one of its own');
  const k = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/key`, payload: { key: 'select', player: `air:${id}` } });
  assert.deepEqual([k.statusCode, k.json()], [200, { ok: true }]);
  assert.deepEqual(tv.keys, tap(6));
  // A film sent to another box: never this box's remote.
  const other = await open('air:ffffffffffff');
  assert.deepEqual([other.statusCode, other.json()], [409, { ok: false, error: 'unsure_box' }]);
  // The film ended: its remote is refused, a key too.
  airOn = false;
  const ended = await app.inject({ method: 'POST', url: `/api/appletvs/${id}/remote/key`, payload: { key: 'select', player: `air:${id}` } });
  assert.deepEqual([ended.statusCode, ended.json()], [409, { ok: false, error: 'unsure_box' }]);
  assert.deepEqual(tv.keys, tap(6), 'a key went to the box after the film ended');
  w.p.remoteClose(id);
  await until('closed', () => tv.open === 0);
  await app.close();
  await tv.stop();
});
