// Core's side of the pairing, talking end to end with a stand-in Apple TV on this machine (test/appletvstandin.ts):
// the whole exchange with the code, the check with the keys it leaves, and every way a box can fail in between.
// Nothing here was tried on a real Apple TV; what these tests prove is that Core's half and the stand-in's half,
// written apart, agree, and that Core ends cleanly whatever comes back.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { StandInAppleTv, type Script } from './appletvstandin.ts';
import net from 'node:net';
import { CompanionLink, PairError, pairSetupAsk, pairSetupFinish, pairVerify, type AppleTvCredentials } from '../src/tv/appletv/link.ts';
import { frameEncode } from '../src/tv/appletv/frames.ts';
import { opackEncode } from '../src/tv/appletv/opack.ts';
import { tlvEncode } from '../src/tv/appletv/tlv8.ts';

const HOME = [127, 0, 0, 1].join('.');
const unhandled: unknown[] = [];
process.on('unhandledRejection', (e) => unhandled.push(e));
after(() => assert.deepEqual(unhandled, [], 'a promise was rejected with nobody listening'));

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function box(script: Partial<Script> = {}) {
  const tv = new StandInAppleTv(script);
  await tv.start();
  return tv;
}
/** A whole pair-setup against the stand-in; gives what happened, and always closes. */
async function pair(tv: StandInAppleTv, code: string, limitMs = 5000) {
  const steps: string[] = [];
  const trace = (l: string) => void steps.push(l);
  let link: CompanionLink | null = null;
  try {
    link = await CompanionLink.connect(HOME, tv.port, limitMs);
    const asked = await pairSetupAsk(link, limitMs, trace);
    const done = await pairSetupFinish(link, asked, code, 'CineHarbor', limitMs, trace);
    return { ...done, steps, error: null as PairError | null };
  } catch (err) {
    assert.ok(err instanceof PairError, `a failure is always a PairError, got ${String(err)}`);
    return { credentials: null, signed: false, steps, error: err };
  } finally {
    link?.close();
  }
}
async function verify(tv: StandInAppleTv, c: AppleTvCredentials, limitMs = 5000) {
  const steps: string[] = [];
  let link: CompanionLink | null = null;
  try {
    link = await CompanionLink.connect(HOME, tv.port, limitMs);
    return { keys: await pairVerify(link, c, limitMs, (l) => void steps.push(l)), steps, error: null as PairError | null };
  } catch (err) {
    assert.ok(err instanceof PairError);
    return { keys: null, steps, error: err };
  } finally {
    link?.close();
  }
}
/** Every socket of the stand-in is closed soon after. */
async function allClosed(tv: StandInAppleTv) {
  for (let i = 0; i < 50 && tv.open; i++) await tick();
  assert.equal(tv.open, 0, 'a connection to the box was left open');
}

test('with the code on the screen both sides end up holding the other key, and a check with those keys is accepted', async () => {
  const tv = await box({ pin: '7391' });
  const r = await pair(tv, '7391');
  assert.equal(r.error, null);
  assert.equal(r.signed, true);
  const c = r.credentials!;
  assert.equal(tv.codesShown, 1);
  assert.deepEqual(tv.heard, ['M1', 'M3', 'M5']);
  // The box knows us by the name and the key we sent; we know the box by its identifier and its key.
  assert.match(c.clientId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(tv.paired.size, 1);
  assert.ok(tv.paired.has(c.clientId));
  assert.equal(Buffer.from(c.boxId, 'hex').toString(), tv.id.toString());
  assert.deepEqual(tv.names, ['CineHarbor']);
  const v = await verify(tv, c);
  assert.equal(v.error, null);
  // What we send with is what the box reads with, and the other way round.
  assert.ok(v.keys!.out.equals(tv.linkKeys!.in) && v.keys!.in.equals(tv.linkKeys!.out));
  assert.equal(tv.codesShown, 1, 'a check never puts a code on the screen');
  // The trace names every message; it holds no value: not the code, no long run of hex, nothing of the keys.
  const said = [...r.steps, ...v.steps].join('\n');
  for (const want of ['setup M1 sent', 'answer to setup M1: keys _pd,_pwTy; fields 06:1 02:16 03:384 1b:1', 'setup M4: the proof of the box is good', 'setup M6: the signature of the box is good', 'verify M2: signed by the box that was paired', 'verify M4: the box accepts our key'])
    assert.ok(said.includes(want), `the trace says "${want}"\n${said}`);
  assert.ok(!said.includes('7391'));
  assert.ok(!/[0-9a-f]{12,}/i.test(said));
  for (const secret of Object.values(c)) assert.ok(!said.includes(secret));
  // The code itself never crosses the wire, in any writing of it.
  const wire = Buffer.concat(tv.received);
  assert.equal(wire.indexOf('7391'), -1);
  await allClosed(tv);
  await tv.stop();
});

test('a wrong code is told as a wrong code, nothing is kept, and the next try with the right code works', async () => {
  const tv = await box({ pin: '4242' });
  const wrong = await pair(tv, '4243');
  assert.equal(wrong.error?.code, 'wrong_code');
  assert.equal(wrong.credentials, null);
  assert.equal(tv.paired.size, 0);
  assert.ok(wrong.steps.some((l) => l === 'answer to setup M3: the box said no, kind 2'));
  await allClosed(tv);
  const right = await pair(tv, '4242');
  assert.equal(right.error, null);
  assert.equal(tv.codesShown, 2);
  await tv.stop();
});

for (const at of ['connect', 'M1', 'M3', 'M5'] as const)
  test(`the box closing the connection at ${at} ends the pairing as "closed", with our side closed too`, async () => {
    const tv = await box({ closeAt: at });
    const r = await pair(tv, '1111');
    assert.ok(r.error?.code === 'closed', `got ${r.error?.code}`);
    await allClosed(tv);
    await tv.stop();
  });

test('a slow box is waited for up to the limit, and no longer', async () => {
  const slow = await box({ slowMs: 150 });
  assert.equal((await pair(slow, '1111', 3000)).error, null);
  await slow.stop();
  const slower = await box({ slowMs: 600 });
  const t0 = Date.now();
  const r = await pair(slower, '1111', 200);
  assert.equal(r.error?.code, 'box_no_answer');
  assert.ok(Date.now() - t0 < 1500);
  assert.ok(r.steps.includes('setup M1: no answer (box_no_answer)'));
  await allClosed(slower);
  await slower.stop();
  const silent = await box({ silentAt: 'M3' });
  assert.equal((await pair(silent, '1111', 200)).error?.code, 'box_no_answer');
  await allClosed(silent);
  await silent.stop();
});

test('nothing listening where the box should be is "no answer", within the limit', async () => {
  const tv = await box();
  const port = tv.port;
  await tv.stop();
  await assert.rejects(CompanionLink.connect(HOME, port, 500), (e) => e instanceof PairError && e.code === 'box_no_answer');
});

for (const at of ['M1', 'M3', 'M5'] as const)
  test(`an answer to ${at} that is not the protocol ends the pairing as such, and nothing is kept`, async () => {
    const tv = await box({ garbageAt: at });
    const r = await pair(tv, '1111');
    assert.equal(r.error?.code, 'garbage');
    assert.equal(r.credentials, null);
    await allClosed(tv);
    await tv.stop();
  });

test('a frame that says it is 16 MB long is refused at its header: the connection is dropped and nothing of it is held', async () => {
  const tv = await box({ oversizeAt: 'M1' });
  const before = process.memoryUsage().arrayBuffers;
  const r = await pair(tv, '1111');
  assert.equal(r.error?.code, 'garbage');
  assert.ok(process.memoryUsage().arrayBuffers - before < 4 * 1024 * 1024);
  await allClosed(tv);
  await tv.stop();
});

test('frames nobody asked for are passed over: keep-alives as a waiting box sends them, a few others; a flood of either ends the connection', async () => {
  const chatty = await box({ chatter: true, trickle: true });
  assert.equal((await pair(chatty, '1111')).error, null);
  await chatty.stop();
  // A keep-alive every few seconds for the three minutes a code may wait is some dozens: hundreds are still fine.
  const alive = await box({ flood: 500 });
  assert.equal((await pair(alive, '1111')).error, null);
  await alive.stop();
  for (const script of [{ flood: 6000 }, { flood: 30, floodType: 9 }]) {
    const flood = await box(script);
    const r = await pair(flood, '1111');
    assert.equal(r.error?.code, 'garbage', JSON.stringify(script));
    await allClosed(flood);
    await flood.stop();
  }
});

test('each "no" of the box has its own plain reason: not allowed, wait, too many tries, busy, full', async () => {
  const cases: [Script['errorAt'], string, number | undefined][] = [
    [{ step: 'M1', code: 6 }, 'not_allowed', undefined],
    [{ step: 'M1', code: 3, backOff: 300 }, 'wait', 300],
    [{ step: 'M3', code: 3, backOff: 45 }, 'wait', 45],
    // A box cannot switch Pair off for most of a day: the longest wait taken from it is an hour.
    [{ step: 'M3', code: 3, backOff: 60_000 }, 'wait', 3600],
    [{ step: 'M1', code: 5 }, 'too_many', undefined],
    [{ step: 'M1', code: 7 }, 'busy', undefined],
    [{ step: 'M5', code: 4 }, 'full', undefined],
    [{ step: 'M1', code: 1 }, 'box_said_no', undefined],
    [{ step: 'M1', code: 2 }, 'box_said_no', undefined],
  ];
  for (const [errorAt, code, seconds] of cases) {
    const tv = await box({ errorAt });
    const r = await pair(tv, '1111');
    assert.equal(r.error?.code, code);
    assert.equal(r.error?.seconds, seconds);
    await allClosed(tv);
    await tv.stop();
  }
});

test('something that answers without knowing the code is not paired with', async () => {
  const tv = await box({ badProof: true });
  const r = await pair(tv, '1111');
  assert.equal(r.error?.code, 'box_did_not_know_code');
  assert.equal(r.credentials, null);
  // Our own key was never sent: M5 did not go out.
  assert.deepEqual(tv.heard, ['M1', 'M3']);
  await tv.stop();
});

test("a box whose last signature does not check out is noted, not refused: the check that follows decides", async () => {
  const tv = await box({ badSignature: true });
  const r = await pair(tv, '1111');
  assert.equal(r.error, null);
  assert.equal(r.signed, false);
  assert.ok(r.steps.some((l) => l.startsWith('setup M6: the signature of the box did not check out')));
  // The box does hold the key it sent, so the check with the kept keys is good.
  assert.equal((await verify(tv, r.credentials!)).error, null);
  await tv.stop();
});

test('a check tells apart: accepted, refused by the box, another box answering, a box that closes, silence, nonsense', async () => {
  const tv = await box();
  const c = (await pair(tv, '1111')).credentials!;
  assert.equal((await verify(tv, c)).error, null);
  tv.script.forgot = true;
  const refused = await verify(tv, c);
  assert.equal(refused.error?.code, 'refused');
  assert.ok(refused.steps.includes('answer to verify M3: the box said no, kind 2'));
  tv.script.forgot = false;
  tv.script.impostor = true;
  assert.equal((await verify(tv, c)).error?.code, 'not_this_box');
  // Never sent to an impostor: our own identifier and signature (the third message).
  assert.equal(tv.heard.filter((h) => h === 'V3').length, 2);
  tv.script.impostor = false;
  // Keys for another box (its identifier is not this one's).
  assert.equal((await verify(tv, { ...c, boxId: Buffer.from('some other box').toString('hex') })).error?.code, 'not_this_box');
  // Our key changed: the box refuses.
  const second = await box();
  const other = (await pair(second, '1111')).credentials!;
  await second.stop();
  assert.equal((await verify(tv, { ...c, seed: other.seed })).error?.code, 'refused');
  for (const [script, code] of [[{ closeAt: 'V1' }, 'closed'], [{ closeAt: 'V3' }, 'closed'], [{ silentAt: 'V1' }, 'box_no_answer'], [{ garbageAt: 'V1' }, 'garbage'], [{ garbageAt: 'V3' }, 'garbage'], [{ oversizeAt: 'V1' }, 'garbage']] as [Partial<Script>, string][]) {
    Object.assign(tv.script, { closeAt: undefined, silentAt: undefined, garbageAt: undefined, oversizeAt: undefined }, script);
    assert.equal((await verify(tv, c, 300)).error?.code, code, JSON.stringify(script));
    await allClosed(tv);
  }
  assert.equal(tv.codesShown, 1, 'no check ever put a code on the screen');
  await tv.stop();
});

// --- what the trace says of frames nobody asked for ---------------------------------------------------------------------
/** A box that answers the first thing it is sent with these bytes, whatever they are. Gives the trace and how the asking ended. */
async function answeredWith(bytes: Buffer, limitMs = 500) {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => s.write(bytes));
  });
  await new Promise<void>((r) => server.listen(0, HOME, r));
  const link = await CompanionLink.connect(HOME, (server.address() as net.AddressInfo).port, 1000);
  const lines: string[] = [];
  const end = await pairSetupAsk(link, limitMs, (l) => void lines.push(l)).then(() => 'answered', (e: PairError) => e.code);
  lines.push(...link.takeNotes());
  link.close();
  await new Promise<void>((r) => server.close(() => r()));
  return { end, lines };
}
const M2 = opackEncode({ _pd: tlvEncode([[6, Buffer.from([2])], [2, Buffer.alloc(16, 1)], [3, Buffer.alloc(384, 2)]]) });

test('an answer that comes in another kind of frame than expected is named in the trace with its type and length', async () => {
  const r = await answeredWith(frameEncode(3, M2));
  assert.equal(r.end, 'box_no_answer');
  assert.deepEqual(r.lines, ['setup M1 sent', 'setup M1: no answer (box_no_answer)', `frames passed over: 03 x1 (${M2.length} bytes)`]);
});

test('keep-alives that carry a byte are keep-alives, not nonsense: the answer after 21 of them is taken, and the trace counts them', async () => {
  const r = await answeredWith(Buffer.concat([...Array.from({ length: 21 }, () => frameEncode(1, Buffer.from([0]))), frameEncode(9, Buffer.alloc(40)), frameEncode(4, M2)]));
  assert.equal(r.end, 'answered');
  // Said once, when the exchange ended: the count starts again after it was written.
  assert.deepEqual(r.lines.filter((l) => l.startsWith('frames passed over')), ['frames passed over: 01 x21 (largest 1 byte), 09 x1 (40 bytes)']);
});

test('a frame whose header names more than is ever taken is said in the trace with the number it named', async () => {
  const r = await answeredWith(Buffer.from([4, 0x01, 0x11, 0x70]));
  assert.equal(r.end, 'garbage');
  assert.deepEqual(r.lines, ['setup M1 sent', 'setup M1: no answer (garbage)', 'a frame header (type 04) named 70000 bytes, more than is taken from a box: the connection was dropped']);
});

test('more than 20 frames of other kinds end the connection, and the trace says which kinds came', async () => {
  const r = await answeredWith(Buffer.concat(Array.from({ length: 30 }, (_, i) => frameEncode(i < 25 ? 9 : 0x12, Buffer.alloc(i + 1)))));
  assert.equal(r.end, 'garbage');
  assert.deepEqual(r.lines.slice(-1), ['frames passed over: 09 x21 (largest 21 bytes)']);
});

test("the trace spells a key of the box's answer only when it is shaped like the link's own keys; any other name the box made up is counted, never written", async () => {
  // The first answer with keys a box could choose: one shaped like the link's, and names made of what must never be in a report.
  const hostile = { _pd: tlvEncode([[6, Buffer.from([2])], [2, Buffer.alloc(16, 1)], [3, Buffer.alloc(384, 2)]]), _pwTy: 1, _zz: 1, 'seed=0123456789abcdef0123456789abcdef': 1, '_seven77': 1, '_toolongname': 1, 'Den-Apple-TV.local': 1, '_a b': 1, '': 1 };
  const r = await answeredWith(frameEncode(4, opackEncode(hostile)));
  assert.equal(r.end, 'answered');
  assert.deepEqual(r.lines, ['setup M1 sent', 'answer to setup M1: keys _pd,_pwTy,_zz and 6 other; fields 06:1 02:16 03:384']);
  // And when the pairing data is missing, the same rule for the names.
  const bare = await answeredWith(frameEncode(4, opackEncode({ _em: 'x', 'seed=0123456789abcdef0123456789abcdef': 1 })));
  assert.equal(bare.end, 'garbage');
  assert.deepEqual(bare.lines, ['setup M1 sent', 'answer to setup M1: no pairing data (keys: _em and 1 other)']);
});
