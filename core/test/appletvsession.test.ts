// The sealed session after pair-verify (src/tv/appletv/session.ts), and the one thing it is used for in this step:
// asking a box whether it is awake and which apps are on it. Against the stand-in Apple TV on this machine
// (test/appletvstandin.ts), which answers as the open implementations say a box does. Nothing here was tried on a
// real Apple TV: what is proven is that the two halves agree and that the asking ends cleanly whatever comes back.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { StandInAppleTv, type Script } from './appletvstandin.ts';
import { CompanionLink, pairSetupAsk, pairSetupFinish, pairVerify, type AppleTvCredentials } from '../src/tv/appletv/link.ts';
import { REMOTE_KEYS, RemoteSession, SealedSession, actBox, askBox, findPlex, isPlexId, kindOf, sessionHalf, shapeOf, type Acted, type Asked, type Order, type RemoteKey } from '../src/tv/appletv/session.ts';
import { countNonce, unseal } from '../src/tv/appletv/hap.ts';
import { opackDecode } from '../src/tv/appletv/opack.ts';

const HOME = [127, 0, 0, 1].join('.');
const unhandled: unknown[] = [];
process.on('unhandledRejection', (e) => unhandled.push(e));
after(() => assert.deepEqual(unhandled, [], 'a promise was rejected with nobody listening'));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const WHO = { id: 'c0ffee00c0ff', pubId: 'AA:BB:CC:00:11:22', clientId: 'made-up-client-id' };
/** A stand-in that is already paired with us. */
/** Every stand-in of this file, stopped at its end: a failed assertion before a test's own stop never leaves a server open. */
const standIns: StandInAppleTv[] = [];
after(async () => {
  for (const tv of standIns) await tv.stop().catch(() => {});
});
async function pairedBox(script: Partial<Script> = {}) {
  const tv = new StandInAppleTv({ pin: '1111' });
  standIns.push(tv);
  await tv.start();
  const link = await CompanionLink.connect(HOME, tv.port, 3000);
  const asked = await pairSetupAsk(link, 3000, () => {});
  const { credentials } = await pairSetupFinish(link, asked, '1111', 'CineHarbor', 3000, () => {});
  link.close();
  Object.assign(tv.script, script);
  return { tv, credentials };
}
/** Connects, proves the keys and asks; gives the result and the trace with every time written as N. */
async function ask(tv: StandInAppleTv, c: AppleTvCredentials, limits: { stepMs?: number; wholeMs?: number } = {}) {
  const lines: string[] = [];
  const trace = (l: string) => void lines.push(l.replace(/\b\d+ ms\b/g, 'N ms'));
  const link = await CompanionLink.connect(HOME, tv.port, 3000);
  let said: Asked;
  try {
    const keys = await pairVerify(link, c, 3000, () => {});
    said = await askBox(link, keys, WHO, { stepMs: limits.stepMs ?? 2000, until: Date.now() + (limits.wholeMs ?? 8000) }, trace);
    link.takeNotes().forEach(trace);
  } finally {
    link.close();
  }
  for (let i = 0; i < 50 && tv.open; i++) await tick();
  assert.equal(tv.open, 0, 'the connection to the box was left open');
  return { said, lines };
}
/** The three questions and the one message the power question needs. */
/** The user accounts the stand-in has (made up). */
const ACCOUNTS = [{ id: 'acct-0001', name: 'Den Profile' }, { id: 'acct-0002', name: 'Study Profile' }];
const FIVE = ['_systemInfo', 'TVRCSessionStart', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchAttentionState'];
/** Every session (S2-1): who asks, the remote services' session, the message the power question needs, the questions, the session stopped. */
const ASK = ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchUserAccountsEvent', 'FetchAttentionState', '_sessionStop'];
const OPEN = ['_systemInfo: answered in N ms: keys _c:dict(0) _t:number _x:number; content none', '_sessionStart: answered in N ms: keys _c:dict(1) _t:number _x:number; content _sid:number', "_sessionStart: the box's half of the session id is a number below 2^31"];
const STOP = '_sessionStop: answered in N ms: keys _c:dict(0) _t:number _x:number; content none';
/** Never sent by anything in this step: touch, typing, events, keys but wake and sleep, media control. */
const NEVER = ['_touchStart', '_touchStop', '_tiStart', '_tiStop', '_interest', '_hidT', '_mcc'];

test('a sealed request is a frame of type 8 whose header names the sealed length; it opens with the count of frames sent so far and the header as extra data', async () => {
  const keys = { out: Buffer.alloc(32, 7), in: Buffer.alloc(32, 9) };
  const sent: Buffer[] = [];
  const fake = { taker: null, onEnd: null, send: (b: Buffer) => (sent.push(b), true), drop: () => {} };
  const s = new SealedSession(fake as never, keys, () => {});
  void s.ask('FetchAttentionState', {}, 30);
  void s.ask('_systemInfo', { name: 'CineHarbor', _cf: 512 }, 30);
  await tick(60);
  assert.equal(sent.length, 2);
  const opened = sent.map((f, n) => {
    assert.equal(f[0], 8);
    assert.equal(f.readUIntBE(1, 3), f.length - 4, 'the header names the sealed length, tag and all');
    // Opened with the n-th count, small end first, and the four header bytes as extra data; with any other, not at all.
    assert.throws(() => unseal(keys.out, countNonce(n + 1), f.subarray(4), f.subarray(0, 4)), /seal_bad/);
    assert.throws(() => unseal(keys.out, countNonce(n), f.subarray(4), Buffer.from([8, 0, 0, 0])), /seal_bad/);
    return opackDecode(unseal(keys.out, countNonce(n), f.subarray(4), f.subarray(0, 4))) as Record<string, unknown>;
  });
  assert.deepEqual(Object.keys(opened[0]), ['_i', '_t', '_c', '_x']);
  assert.deepEqual([opened[0]._i, opened[0]._t, { ...(opened[0]._c as object) }], ['FetchAttentionState', 2, {}]);
  assert.deepEqual({ ...(opened[1]._c as object) }, { name: 'CineHarbor', _cf: 512 });
  assert.equal(opened[1]._x, (opened[0]._x as number) + 1, 'each request has the next number');
});

test('asking a box sends who asks, starts the remote services\' session, the one message the power question needs, the two questions, the power question again, stops the session, and nothing else', async () => {
  const { tv, credentials } = await pairedBox();
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual(said, { power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', answered: 3, refused: 0, accounts: ACCOUNTS });
  assert.deepEqual(tv.asked, ASK);
  // Nothing whose purpose is touch, typing or events; nothing that opens, wakes, presses or plays.
  for (const never of [...NEVER, '_hidC', '_launchApp']) assert.ok(!tv.asked.includes(never));
  assert.equal(tv.unopened, 0);
  // Who asks: the values the open implementations send, our name, and two made-up identifiers.
  assert.deepEqual(tv.carried._systemInfo, { _bf: 0, _cf: 512, _clFl: 128, _i: WHO.id, _idsID: WHO.clientId, _pubID: WHO.pubId, _sf: 256, _sv: '170.18', model: 'iPhone10,6', name: 'CineHarbor' });
  assert.deepEqual(tv.carried.TVRCSessionStart, { ProtocolVersionKey: '1.2' });
  assert.deepEqual(tv.carried.FetchLaunchableApplicationsEvent, {});
  // The trace: each message by name, the time to its answer, the answer's keys with the kind and size of each
  // value; of values only the power state's word, the number of apps and Plex's own bundle id.
  assert.deepEqual(lines, [
    ...OPEN,
    'TVRCSessionStart: answered in N ms: keys _c:dict(0) _t:number _x:number; content none',
    'FetchAttentionState: answered in N ms: keys _c:dict(1) _t:number _x:number; content state:number',
    'FetchAttentionState: the box is awake',
    'FetchLaunchableApplicationsEvent: answered in N ms: keys _c:dict(3) _t:number _x:number; content 3 entries, not spelled',
    'apps listed: 3',
    'Plex among them: yes, by its bundle id (com.plexapp.plex)',
    'FetchUserAccountsEvent: answered in N ms: keys _c:dict(2) _t:number _x:number; content 2 entries, not spelled',
    'the list of accounts: 2 entries, each a text',
    'user accounts: 2',
    'FetchAttentionState (again, at the end): answered in N ms: keys _c:dict(1) _t:number _x:number; content state:number',
    'FetchAttentionState (again, at the end): the box is awake',
    STOP,
  ]);
  await tv.stop();
});

test('a box that answers nothing is asked every question all the same, each said as unanswered, and the asking ends within its limits', async () => {
  const { tv, credentials } = await pairedBox({ quietTo: ASK });
  const t0 = Date.now();
  const { said, lines } = await ask(tv, credentials, { stepMs: 120 });
  assert.ok(Date.now() - t0 < 1500);
  assert.deepEqual(said, { power: 'unknown', powerAtEnd: 'unknown', apps: null, plex: 'unknown', answered: 0, refused: 0 });
  // A session that did not start is not stopped.
  assert.deepEqual(tv.asked, ASK.slice(0, -1));
  assert.deepEqual(lines, ['_systemInfo: no answer in N ms', '_sessionStart: no answer in N ms', 'the session of the remote services was not started: the questions are asked all the same', 'TVRCSessionStart: no answer in N ms', 'FetchAttentionState: no answer in N ms', 'FetchLaunchableApplicationsEvent: no answer in N ms', 'FetchUserAccountsEvent: no answer in N ms', 'FetchAttentionState (again, at the end): no answer in N ms']);
  await tv.stop();
});

test('one question that gets no answer does not stop the next: each stands alone', async () => {
  const { tv, credentials } = await pairedBox({ quietTo: ['TVRCSessionStart', 'FetchAttentionState'] });
  const { said, lines } = await ask(tv, credentials, { stepMs: 120 });
  assert.deepEqual(said, { power: 'unknown', powerAtEnd: 'unknown', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', answered: 1, refused: 0, accounts: ACCOUNTS });
  assert.ok(lines.includes('TVRCSessionStart: no answer in N ms') && lines.includes('apps listed: 3'));
  await tv.stop();
});

test('a question given less than 20 ms of the whole asking is not sent: it is said as not asked, and nothing waits for it', async () => {
  const sent: Buffer[] = [];
  const lines: string[] = [];
  const fake = { taker: null, onEnd: null, send: (b: Buffer) => (sent.push(b), true), drop: () => {} };
  const s = new SealedSession(fake as never, { out: Buffer.alloc(32, 7), in: Buffer.alloc(32, 9) }, (l) => void lines.push(l));
  for (const ms of [0, 1, 19]) assert.deepEqual(await s.ask('FetchAttentionState', {}, ms), { ok: false, ms: 0, why: 'no_answer' });
  assert.equal(sent.length, 0);
  assert.deepEqual(lines, Array(3).fill('FetchAttentionState: not asked (the time of the whole asking was over)'));
});

test('the time of the whole asking is a limit of its own: what is left when it is over is said as not asked', async () => {
  // The two silent questions use the whole time between them; a timer that fires a little early (as Node's can, by
  // its clock) leaves less than the 20 ms a question needs, so the rest is never sent, whatever the machine's load.
  const { tv, credentials } = await pairedBox({ quietTo: ['_systemInfo', '_sessionStart'] });
  const { lines } = await ask(tv, credentials, { stepMs: 300, wholeMs: 500 });
  assert.deepEqual(lines.slice(0, 3), ['_systemInfo: no answer in N ms', '_sessionStart: no answer in N ms', 'the session of the remote services was not started: the questions are asked all the same']);
  assert.deepEqual(lines.slice(3), ['TVRCSessionStart: not asked (the time of the whole asking was over)', 'FetchAttentionState: not asked (the time of the whole asking was over)', 'FetchLaunchableApplicationsEvent: not asked (the time of the whole asking was over)', 'FetchUserAccountsEvent: not asked (the time of the whole asking was over)', 'FetchAttentionState (again, at the end): not asked (the time of the whole asking was over)']);
  assert.deepEqual(tv.asked, ['_systemInfo', '_sessionStart']);
  await tv.stop();
});

test('a box that closes the connection in the middle of a question: what was answered before stands, the rest is said as not asked', async () => {
  const { tv, credentials } = await pairedBox({ closeOn: 'FetchLaunchableApplicationsEvent' });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual(said, { power: 'awake', powerAtEnd: 'unknown', apps: null, plex: 'unknown', answered: 1, refused: 0 });
  assert.deepEqual(lines.slice(-4), ['FetchLaunchableApplicationsEvent: no answer (the box closed the connection after N ms)', 'FetchUserAccountsEvent: not asked (the connection was gone)', 'FetchAttentionState (again, at the end): not asked (the connection was gone)', '_sessionStop: not asked (the connection was gone)']);
  await tv.stop();
});

test('an answer sealed with the wrong count does not open: said once with its size, the connection is dropped, nothing of it is believed', async () => {
  const { tv, credentials } = await pairedBox({ wrongNonce: true });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual(said, { power: 'unknown', powerAtEnd: 'unknown', apps: null, plex: 'unknown', answered: 0, refused: 0 });
  assert.match(lines[0], /^a sealed frame did not open \(the box's frame 1, \d+ bytes\): the connection was dropped$/);
  assert.deepEqual(lines.slice(1), ['_systemInfo: no answer (the connection was dropped after N ms)', '_sessionStart: not asked (the connection was dropped)', 'the session of the remote services was not started: the questions are asked all the same', 'TVRCSessionStart: not asked (the connection was dropped)', 'FetchAttentionState: not asked (the connection was dropped)', 'FetchLaunchableApplicationsEvent: not asked (the connection was dropped)', 'FetchUserAccountsEvent: not asked (the connection was dropped)', 'FetchAttentionState (again, at the end): not asked (the connection was dropped)']);
  assert.deepEqual(tv.asked, ['_systemInfo']);
  await tv.stop();
});

test('a list of 300 apps, written with references, is read whole: the count and Plex are said, and no other app by id or name', async () => {
  const apps: Record<string, string> = {};
  for (let i = 0; i < 299; i++) apps[`com.example.private-app-${i}`] = i % 3 ? 'Secret Films' : `Private Name ${i}`;
  apps['com.plexapp.plex'] = 'Plex';
  const { tv, credentials } = await pairedBox({ apps, refs: true });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual([said.apps, said.plex, said.plexId], [300, 'yes', 'com.plexapp.plex']);
  const all = lines.join('\n');
  assert.ok(all.includes('content 300 entries, not spelled') && all.includes('apps listed: 300'));
  assert.ok(!/private|Secret|example/i.test(all), all);
  await tv.stop();
});

test('Plex is Plex only by its own bundle id, or by an id one of whose dotted parts is exactly its name; an app that merely holds the letters is counted, never named, kept or believed', () => {
  const found = (apps: Record<string, unknown>) => findPlex(apps as never);
  assert.deepEqual(found({ 'com.example.a': 'A', 'com.plexapp.plex': 'Plex' }), { plex: 'yes', plexId: 'com.plexapp.plex', how: 'yes, by its bundle id (com.plexapp.plex)' });
  assert.deepEqual(found({ 'COM.PlexApp.Plex': 'Plex' }).plexId, 'COM.PlexApp.Plex');
  // Another id of Plex's own: one that begins as Plex's ids do.
  assert.deepEqual(found({ 'tv.plex.experience': 'Something' }), { plex: 'yes', plexId: 'tv.plex.experience', how: 'yes, by a bundle id that begins as Plex\'s do (tv.plex.experience)' });
  assert.equal(found({ 'com.plexapp.tvos': 'Plex' }).plexId, 'com.plexapp.tvos');
  assert.equal(found({ 'TV.Plex.App': 'Plex' }).plexId, 'TV.Plex.App');
  // An id that only has "plex" as one of its parts is anybody's: counted, never named, kept or believed.
  const foreign = { 'com.other.plex': 'Plex', 'plex.evil.app': 'Plex', 'com.plexapp': 'Plex', PLEX: 'Plex', 'plex..x': 'x', 'com.plexapp.': 'x', 'tv.plex.': 'x', 'xcom.plexapp.plex': 'x' };
  assert.deepEqual(found(foreign), { plex: 'no', how: "no (other bundle ids that hold the letters 'plex': 8 · a name like Plex's with an id not like Plex's: 4)" });
  // Other apps whose ids hold the letters: a search app, a TV app, a camera, and Plex's own music player.
  const others = { 'ai.perplexity.app': 'Perplexity', 'com.simplex.tv': 'Simplex', 'com.example.duplexcam': 'Camera', 'com.plexapp.plexamp': 'Plexamp' };
  assert.deepEqual(found(others), { plex: 'no', how: "no (other bundle ids that hold the letters 'plex': 4 · a name like Plex's with an id not like Plex's: 0)" });
  for (const id of Object.keys(others)) assert.ok(!JSON.stringify(found(others)).includes(id));
  // Plexamp beside Plex: Plex is found by its own id, and the music player is not taken for it.
  assert.equal(found({ 'com.plexapp.plexamp': 'Plexamp', 'com.plexapp.plex': 'Plex' }).plexId, 'com.plexapp.plex');
  assert.equal(found({ 'tv.plex.plexamp': 'Plexamp' }).plex, 'no');
  // An app that only calls itself "Plex": not believed, and said as a count.
  assert.deepEqual(found({ 'com.example.tv': ' plex ', 'com.simplex.tv': 'Plex' }), { plex: 'no', how: "no (other bundle ids that hold the letters 'plex': 1 · a name like Plex's with an id not like Plex's: 2)" });
  assert.equal(found({ 'com.example.one': 'Plex: Watch Films', 'com.example.two': 7 }).how, "no (other bundle ids that hold the letters 'plex': 0 · a name like Plex's with an id not like Plex's: 0)");
  // An id with a part that is the name but of a shape no bundle id has is not Plex either.
  assert.equal(found({ 'tv.plex.with spaces and a key 0123456789abcdef': 'x' }).plex, 'no');
  assert.equal(found({}).plex, 'no');
});

test('a box without Plex that has an app whose id holds its letters: the card says not found and nothing of that app is in the result or the trace', async () => {
  const { tv, credentials } = await pairedBox({ apps: { 'ai.perplexity.app': 'Perplexity', 'com.simplex.tv': 'Plex', 'com.plexapp.plexamp': 'Plexamp', 'com.example.films': 'Films' } });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual([said.apps, said.plex, said.plexId], [4, 'no', undefined]);
  assert.ok(lines.includes("Plex among them: no (other bundle ids that hold the letters 'plex': 3 · a name like Plex's with an id not like Plex's: 1)"));
  assert.ok(!/perplexity|simplex|plexamp/i.test(lines.join('\n')));
  await tv.stop();
});

test('an answer of the wrong kind is said as its kind, and read as "the box did not say"', async () => {
  const { tv, credentials } = await pairedBox({ oddTo: ['FetchAttentionState', 'FetchLaunchableApplicationsEvent'] });
  const { said, lines } = await ask(tv, credentials);
  // The box did answer (three times), though with nothing that can be read.
  assert.deepEqual(said, { power: 'unknown', powerAtEnd: 'unknown', apps: null, plex: 'unknown', answered: 3, refused: 0, accounts: ACCOUNTS });
  assert.ok(lines.includes('FetchAttentionState: its "state" is text(5), not a small number: the box did not say'));
  assert.ok(lines.includes('FetchLaunchableApplicationsEvent: answered in N ms: keys _c:text(16) _t:number _x:number'));
  assert.ok(lines.includes('FetchLaunchableApplicationsEvent: its content is text(16), not a list of apps: the box did not say'));
  assert.ok(!lines.join('\n').includes('three') && !lines.join('\n').includes('not a dictionary'));
  await tv.stop();
});

test("a refusal of the box is its number in the trace and never its text; the next question is still asked", async () => {
  const { tv, credentials } = await pairedBox({ noTo: { TVRCSessionStart: 58822, FetchAttentionState: 3 } });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual([said.power, said.apps, said.plex], ['unknown', 3, 'yes']);
  assert.ok(lines.includes('TVRCSessionStart: the box said no in N ms (_ec 58822): keys _em:text(30) _ec:number _t:number _x:number'));
  assert.ok(lines.includes('FetchAttentionState: the box said no in N ms (_ec 3): keys _em:text(30) _ec:number _t:number _x:number'));
  assert.ok(!/No such thing|Den Apple TV/.test(lines.join('\n')));
  assert.deepEqual(tv.asked, ASK);
  await tv.stop();
});

test('events and answers nobody asked for are counted, by name only when the name is a known one, and disturb no question', async () => {
  const { tv, credentials } = await pairedBox({ talkative: true });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual(said, { power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', answered: 3, refused: 0, accounts: ACCOUNTS });
  assert.deepEqual(lines.slice(-2), ['came without being asked for: TVSystemStatus x8, events of other names x8, answers nobody waited for x8', 'frames passed over: 01 x8 (largest 0 bytes)']);
  assert.ok(!lines.join('\n').includes('SomethingNew'));
  await tv.stop();
});

test('a box asleep when asked and awake at the end is said as woken by the asking', async () => {
  const { tv, credentials } = await pairedBox({ wakes: true });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual([said.power, said.powerAtEnd], ['asleep', 'awake']);
  assert.deepEqual(lines.slice(-2), ['the box was asleep when asked and awake at the end: the asking woke it', STOP]);
  assert.ok(lines.includes('FetchAttentionState: the box is asleep'));
  // The screen saver counts as awake; a number not known is said with the number and counts as not said.
  Object.assign(tv.script, { wakes: false, power: 2 });
  assert.equal((await ask(tv, credentials)).said.power, 'awake');
  tv.script.power = 37;
  const odd = await ask(tv, credentials);
  assert.equal(odd.said.power, 'unknown');
  assert.ok(odd.lines.includes('FetchAttentionState: the box is in a state not known here (number 37)'));
  await tv.stop();
});

test('the kinds and sizes of values are said, never the values; a key is spelled only when shaped like the link\'s own names', () => {
  assert.deepEqual([null, true, 7, 7n, 'abc', Buffer.alloc(4), [1, 2], { a: 1 }, undefined].map((v) => kindOf(v as never)), ['nothing', 'yes/no', 'number', 'number', 'text(3)', 'bytes(4)', 'list(2)', 'dict(1)', 'missing']);
  assert.equal(shapeOf({ _c: {}, state: 3, 'com.example.app': 'x', 'seed=0123456789abcdef0123456789abcdef': 1, 'a b': 1 }), '_c:dict(0) state:number and 3 other');
  assert.equal(shapeOf({ 'com.example.app': 'x', plain: 'y' }, false), '2 other');
  assert.equal(shapeOf({}), 'none');
});

// --- the real boxes (Nov 17): a sleeping AppleTV14,1 refuses with "not handled" until the remote services' session is started ---
test('every session starts the remote services\' session right after who asks and stops it before closing: a box that refuses the questions without it answers at once, with no second try', async () => {
  const { tv, credentials } = await pairedBox({ needsSession: true });
  const connections = tv.connections;
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual(said, { power: 'awake', powerAtEnd: 'awake', apps: 3, plex: 'yes', plexId: 'com.plexapp.plex', answered: 3, refused: 0, accounts: ACCOUNTS });
  assert.equal(tv.connections, connections + 1);
  assert.deepEqual(tv.asked, ASK);
  assert.ok(!lines.some((l) => l.includes('second try')));
  // What starts the session: the service's name and a number of ours; what stops it: the same name and both halves of the id.
  assert.deepEqual(Object.keys(tv.carried._sessionStart), ['_srvT', '_sid']);
  assert.equal(tv.carried._sessionStart._srvT, 'com.apple.tvremoteservices');
  const ours = tv.carried._sessionStart._sid as number;
  assert.ok(Number.isInteger(ours) && ours >= 0 && ours <= 0xffffffff);
  assert.deepEqual(tv.carried._sessionStop, { _srvT: 'com.apple.tvremoteservices', _sid: `number ${(4242n << 32n) | BigInt(ours)}` });
  await tv.stop();
});

test('a box that refuses to start the session (as one that needs none may) is asked all the same, and nothing is stopped that was not started', async () => {
  const { tv, credentials } = await pairedBox({ refuseSession: true });
  const { said, lines } = await ask(tv, credentials);
  assert.deepEqual([said.answered, said.apps, said.plex], [3, 3, 'yes']);
  assert.deepEqual(tv.asked, ASK.slice(0, -1));
  assert.ok(lines.includes('_sessionStart: the box said no in N ms (_ec 58822, _ed RPErrorDomain): keys _x:number _rT:number _ec:number _ed:text(13) _c:dict(0) _t:number; content none'));
  assert.ok(lines.includes('the session of the remote services was not started: the questions are asked all the same'));
  // A box that refuses everything: every question is said as refused, and the result counts them.
  const all = await pairedBox({ refusesAll: true });
  const r = await ask(all.tv, all.credentials);
  assert.deepEqual([r.said.answered, r.said.refused], [0, 3]);
  assert.deepEqual(all.tv.asked, ASK.slice(0, -1));
  await all.tv.stop();
  await tv.stop();
});

test("the box's half of the session id is read in every form it may come in, said by its size only, and stopped with; a form that cannot be read is said so", () => {
  const big = 0x80000001;
  assert.deepEqual(sessionHalf(7), { half: 7n, shape: 'a number below 2^31' });
  assert.deepEqual(sessionHalf(big), { half: BigInt(big), shape: 'a number of 2^31 or more (below 2^32)' });
  assert.deepEqual(sessionHalf(0xffffffff80000001n), { half: BigInt(big), shape: 'a 64-bit number whose high half is all ones (a negative 32-bit number): its low half is used' });
  assert.deepEqual(sessionHalf(-2147483647), { half: BigInt(big), shape: 'a negative number: its low 32 bits are used' });
  assert.deepEqual(sessionHalf(2 ** 40), { half: 0n, shape: 'a number above 2^32: 0 is used' });
  assert.deepEqual(sessionHalf(2n ** 60n), { half: 0n, shape: 'a number above 2^32: 0 is used' });
  assert.deepEqual(sessionHalf('42'), { half: 0n, shape: 'not a number (text(2)): 0 is used' });
  assert.deepEqual(sessionHalf(undefined), { half: 0n, shape: 'not said: 0 is used' });
});

for (const [what, boxSid, shape] of [
  ['a small number', 7, 'a number below 2^31'],
  ['a number of 2^31 or more', 0x80000001, 'a number of 2^31 or more (below 2^32)'],
  ['a sign-extended 64-bit number', 0xffffffff80000001n, 'a 64-bit number whose high half is all ones (a negative 32-bit number): its low half is used'],
] as const)
  test(`a session whose box gave ${what} as its half is stopped with the id the box knows`, async () => {
    const { tv, credentials } = await pairedBox({ boxSid });
    const { lines } = await ask(tv, credentials);
    assert.ok(lines.includes(`_sessionStart: the box's half of the session id is ${shape}`), lines.join('\n'));
    assert.deepEqual(lines.slice(-1), [STOP]);
    await tv.stop();
  });

test("a refused _sessionStop is said with its number, its word, its short message, and whether the box's half was 2^31 or more; a message that is not plain is only measured", async () => {
  const { tv, credentials } = await pairedBox({ stopRefused: true, boxSid: 0x80000001 });
  const { said, lines } = await ask(tv, credentials);
  assert.equal(said.answered, 3, 'a refused stop changes nothing of the answers');
  assert.ok(lines.includes('_sessionStop: the box said no in N ms (_ec 58809, _ed RPErrorDomain, _em Session not found): keys _rT:number _ed:text(13) _c:dict(0) _x:number _em:text(17) _ec:number _t:number; content none'), lines.join('\n'));
  assert.ok(lines.includes("_sessionStop: the box's half of the session id was 2^31 or more: yes"));
  assert.deepEqual(lines.slice(-1), ['_sessionStop: the session was not found under any of the four forms of its id']);
  for (const [message, printed] of [['Den Apple TV 0123456789abcdef0123', false], ['Session not found!', false], ['a'.repeat(41), false], ['Not found', true]] as const) {
    tv.script.stopMessage = message;
    tv.script.boxSid = 7;
    const r = await ask(tv, credentials);
    const first = r.lines.find((l) => l.startsWith('_sessionStop: the box said no'))!;
    assert.equal(first.includes(`_em ${message}`), printed, message);
    if (!printed) assert.ok(!r.lines.join('\n').includes(message));
    assert.ok(r.lines.includes("_sessionStop: the box's half of the session id was 2^31 or more: no"));
  }
  // A box that stops the session it started is told the id it knows; and only _sessionStop's message is ever printed.
  tv.script.stopRefused = false;
  assert.deepEqual((await ask(tv, credentials)).lines.slice(-1), [STOP]);
  await tv.stop();
});

test("the word of a refusal is printed when it is a short plain word of Apple's, and only its size when it is anything else", async () => {
  for (const [word, printed] of [['RPErrorDomain', ', _ed RPErrorDomain'], ['NSOSStatusErrorDomain', ', _ed NSOSStatusErrorDomain'], ['Den Apple TV <b>', ''], ['x'.repeat(41), ''], ['key 0123456789abcdef0123', ''], ['Den Apple TV', ''], ['com.example.kidsbank', ''], [['10', '11', '12', '13'].join('.'), ''], ['Study-TV', '']] as const) {
    const { tv, credentials } = await pairedBox({ refusesAll: true, refusalWord: word });
    const { lines } = await ask(tv, credentials);
    assert.ok(lines.includes(`TVRCSessionStart: the box said no in N ms (_ec 58822${printed}): keys _x:number _rT:number _ec:number _ed:text(${word.length}) _c:dict(0) _t:number; content none`), `${word}\n${lines.join('\n')}`);
    if (!printed) assert.ok(!lines.join('\n').includes(word));
    await tv.stop();
  }
});

test('every message that was sent has its line in the trace, however long the answer: a line is cut, never left out', async () => {
  const { tv, credentials } = await pairedBox({ infoKeys: 14 });
  const { lines } = await ask(tv, credentials);
  const info = lines.find((l) => l.startsWith('_systemInfo:'))!;
  assert.ok(info, lines.join('\n'));
  assert.ok(info.length <= 200, `${info.length} letters`);
  assert.match(info, /^_systemInfo: answered in N ms: keys _c:dict\(14\) _t:number _x:number; content aKeyOfTwentyLettersa:text\(20\) .* \(cut\)$/);
  // One line per message sent, in the order sent.
  for (const name of ASK) assert.ok(lines.some((l) => l.startsWith(`${name}:`) || l.startsWith(`${name} (`)), name);
  for (const l of lines) assert.ok(l.length <= 200 && /^[\x20-\x7e]+$/.test(l), l);
  await tv.stop();
});

// --- slice 2: wake, sleep, open Plex ------------------------------------------------------------------------------------------------
/** Connects, proves the keys and gives one order; the trace with every time written as N. */
async function order(tv: StandInAppleTv, c: AppleTvCredentials, o: Order, limits: { stepMs?: number; pollMs?: number; launchGapMs?: number; wholeMs?: number; playSettleColdMs?: number; playSettleWarmMs?: number } = {}) {
  const lines: string[] = [];
  const trace = (l: string) => void lines.push(l.replace(/\b\d+ ms\b/g, 'N ms'));
  const link = await CompanionLink.connect(HOME, tv.port, 3000);
  let done: Acted;
  try {
    const keys = await pairVerify(link, c, 3000, () => {});
    done = await actBox(link, keys, WHO, o, { stepMs: limits.stepMs ?? 2000, until: Date.now() + (limits.wholeMs ?? 15_000), pollMs: limits.pollMs ?? 30, polls: 5, launchGapMs: limits.launchGapMs ?? 40, playSettleColdMs: limits.playSettleColdMs ?? 60, playSettleWarmMs: limits.playSettleWarmMs ?? 30 }, trace);
    link.takeNotes().forEach(trace);
  } finally {
    link.close();
  }
  for (let i = 0; i < 50 && tv.open; i++) await tick();
  assert.equal(tv.open, 0, 'the connection to the box was left open');
  return { done, lines };
}
const OPENING = ['_systemInfo', '_sessionStart', 'TVRCSessionStart', 'FetchAttentionState'];
const STOP_FORMS = ["the box's half high, ours low, as the open implementation sends it", "ours high, the box's half low", "the box's half alone", 'ours alone'];

test('"Wake" sends the wake key once, button up only, as the open implementation does; then asks whether the box is awake until it is, and stops the session', async () => {
  const { tv, credentials } = await pairedBox({ power: 1 });
  const { done, lines } = await order(tv, credentials, { what: 'wake' });
  assert.deepEqual(done, { what: 'wake', sent: 'answered', before: 'asleep', after: 'awake' });
  assert.deepEqual(tv.asked, [...OPENING, '_hidC', 'FetchAttentionState', '_sessionStop']);
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  assert.deepEqual(lines.slice(OPEN.length + 3), [
    '_hidC (wake): answered in N ms: keys _c:dict(0) _t:number _x:number; content none',
    'FetchAttentionState (after the order, 1): answered in N ms: keys _c:dict(1) _t:number _x:number; content state:number',
    'FetchAttentionState (after the order, 1): the box is awake',
    STOP,
  ]);
  await tv.stop();
});

test('"Put to sleep" sends the sleep key once, button up only; a box already in the wanted state is still sent the key once (the owner asked)', async () => {
  const { tv, credentials } = await pairedBox({ power: 3 });
  const { done } = await order(tv, credentials, { what: 'sleep' });
  assert.deepEqual(done, { what: 'sleep', sent: 'answered', before: 'awake', after: 'asleep' });
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 12 }]);
  const again = await order(tv, credentials, { what: 'sleep' });
  assert.deepEqual([again.done.before, again.done.after], ['asleep', 'asleep']);
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 12 }, { _hBtS: 2, _hidC: 12 }]);
  await tv.stop();
});

test('after an order the box is asked about its power every step until it says the wanted state, five times at most, and what it said last is the result', async () => {
  const slow = await pairedBox({ power: 1, changesAfterMs: 70 });
  const s = await order(slow.tv, slow.credentials, { what: 'wake' });
  assert.deepEqual([s.done.after, slow.tv.asked.filter((n) => n === 'FetchAttentionState').length], ['awake', 1 + 3]);
  await slow.tv.stop();
  const never = await pairedBox({ power: 1, staysAsleep: true });
  const n = await order(never.tv, never.credentials, { what: 'wake' });
  assert.deepEqual([n.done.sent, n.done.after], ['answered', 'asleep']);
  assert.equal(never.tv.asked.filter((x) => x === 'FetchAttentionState').length, 1 + 5);
  assert.ok(n.lines.includes('FetchAttentionState (after the order, 5): the box is asleep'));
  assert.ok(n.lines.includes('the box did not say the wanted state within 5 askings'));
  await never.tv.stop();
});

test('"Open Plex" asks for the list of apps first, and opens Plex by the bundle id kept, only when the box lists it now', async () => {
  const { tv, credentials } = await pairedBox({ power: 1 });
  const { done, lines } = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
  // Asleep: woken first with the wake key alone (slice 3, pass 2).
  assert.deepEqual(done, { what: 'plex', sent: 'answered', before: 'asleep', after: 'awake', profile: 'none', wokeFirst: true });
  assert.deepEqual(tv.asked, [...OPENING, '_hidC', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', '_launchApp', 'FetchAttentionState', '_sessionStop']);
  assert.deepEqual(tv.carried._launchApp, { _bundleID: 'com.plexapp.plex' });
  assert.deepEqual(tv.launched, ['com.plexapp.plex']);
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  assert.ok(lines.includes('Plex is listed now: opening it by its bundle id (com.plexapp.plex)'));
  // Not listed now (removed since it was asked): nothing is opened.
  tv.script.apps = { 'com.example.films': 'Films' };
  const gone = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
  assert.deepEqual([gone.done.sent, tv.launched.length], ['not_listed', 1]);
  assert.ok(gone.lines.includes('Plex is not listed now: it was not opened'));
  // The list did not come: nothing is opened either.
  Object.assign(tv.script, { apps: undefined, quietTo: ['FetchLaunchableApplicationsEvent'] });
  const unsure = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' }, { stepMs: 100 });
  assert.deepEqual([unsure.done.sent, tv.launched.length], ['not_confirmed', 1]);
  assert.ok(unsure.lines.includes('the list of apps did not come: Plex was not opened'));
  await tv.stop();
});

test('an order the box refuses, does not answer, or is cut off from by a closed connection is said as that, and asks the power once at most', async () => {
  const refuses = await pairedBox({ power: 1, refusesOrders: true });
  const r = await order(refuses.tv, refuses.credentials, { what: 'wake' });
  assert.deepEqual([r.done.sent, r.done.after], ['refused', 'asleep']);
  assert.ok(r.lines.includes('_hidC (wake): the box said no in N ms (_ec 58822, _ed RPErrorDomain): keys _x:number _rT:number _ec:number _ed:text(13) _c:dict(0) _t:number; content none'));
  assert.equal(refuses.tv.asked.filter((x) => x === 'FetchAttentionState').length, 2);
  await refuses.tv.stop();
  const silent = await pairedBox({ power: 1, quietTo: ['_hidC'] });
  const q = await order(silent.tv, silent.credentials, { what: 'sleep' }, { stepMs: 100 });
  assert.equal(q.done.sent, 'no_answer');
  assert.ok(q.lines.includes('_hidC (sleep): no answer in N ms'));
  assert.equal(silent.tv.asked.filter((x) => x === 'FetchAttentionState').length, 2);
  await silent.tv.stop();
  const closes = await pairedBox({ power: 1, closeOn: '_hidC' });
  const c = await order(closes.tv, closes.credentials, { what: 'wake' });
  assert.deepEqual([c.done.sent, c.done.after], ['no_answer', 'unknown']);
  assert.deepEqual(c.lines.slice(-3), ['_hidC (wake): no answer (the box closed the connection after N ms)', 'FetchAttentionState (after the order, 1): not asked (the connection was gone)', '_sessionStop: not asked (the connection was gone)']);
  await closes.tv.stop();
});

test('no order sends anything but its own key or launch: the set of messages of each is exactly known', async () => {
  const { tv, credentials } = await pairedBox({ power: 1 });
  for (const o of [{ what: 'wake' }, { what: 'sleep' }, { what: 'plex', plexId: 'com.plexapp.plex' }] as Order[]) await order(tv, credentials, o);
  for (const never of NEVER) assert.ok(!tv.asked.includes(never), never);
  assert.deepEqual([...new Set(tv.asked)].sort(), ['FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'TVRCSessionStart', '_hidC', '_launchApp', '_sessionStart', '_sessionStop', '_systemInfo']);
  // Open Plex after Put to sleep wakes the box first: the wake key again, and never another.
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }, { _hBtS: 2, _hidC: 12 }, { _hBtS: 2, _hidC: 13 }]);
  assert.deepEqual(tv.launched, ['com.plexapp.plex']);
  // An order of a kind not known here sends nothing at all.
  const before = tv.asked.length;
  await assert.rejects(order(tv, credentials, { what: 'menu' } as never), /not an order/);
  assert.equal(tv.asked.length, before);
  await tv.stop();
});

test('Open Plex never launches an id that is not one of Plex\'s, also when the box lists it; and never when the list of apps did not come', async () => {
  assert.deepEqual(['com.plexapp.plex', 'COM.PLEXAPP.PLEX', 'com.plexapp.tvos', 'tv.plex.app', 'com.secretbank.kids', 'com.other.plex', 'plex.evil.app', 'com.plexapp', 'com.plexapp.plexamp', 'PLEX'].map(isPlexId), [true, true, true, true, false, false, false, false, false, false]);
  const { tv, credentials } = await pairedBox({ power: 3, apps: { 'com.secretbank.kids': 'Bank', 'com.plexapp.plex': 'Plex' } });
  const odd = await order(tv, credentials, { what: 'plex', plexId: 'com.secretbank.kids' });
  assert.equal(odd.done.sent, 'not_listed');
  assert.ok(!tv.asked.includes('_launchApp'));
  assert.ok(odd.lines.includes('the kept bundle id is not one of Plex\'s: nothing was opened'));
  assert.ok(!odd.lines.join('\n').includes('secretbank'));
  // The list of apps does not come: nothing is launched, whatever id is kept.
  tv.script.quietTo = ['FetchLaunchableApplicationsEvent'];
  const silent = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' }, { stepMs: 100 });
  assert.equal(silent.done.sent, 'not_confirmed');
  assert.ok(!tv.asked.includes('_launchApp'));
  await tv.stop();
});

// --- slice 3: the user accounts, the profile for Plex, and the session's stop ------------------------------------------------
test("asking reads the box's user accounts: their ids and names come back to Core, and the trace says only how many", async () => {
  const { tv, credentials } = await pairedBox({ accounts: { 'acct-0001': 'Den Profile', '7': 'Study Profile', 'acct-0003': 'Third Profile' } });
  const { said, lines } = await ask(tv, credentials);
  // (An id that is a number comes first in a list of JavaScript's: the order of the accounts means nothing.)
  const byId = <T extends { id: string }>(l: T[]) => [...l].sort((x, y) => (x.id < y.id ? -1 : 1));
  assert.deepEqual(byId(said.accounts!), byId([{ id: 'acct-0001', name: 'Den Profile' }, { id: '7', name: 'Study Profile' }, { id: 'acct-0003', name: 'Third Profile' }]));
  assert.deepEqual(tv.carried.FetchUserAccountsEvent, {});
  assert.ok(lines.includes('user accounts: 3'));
  assert.ok(!/Profile|acct-/.test(lines.join('\n')), lines.join('\n'));
  // Refused, or not a list: no accounts, said so; the other questions stand.
  tv.script.accounts = null;
  const refused = await ask(tv, credentials);
  assert.equal(refused.said.accounts, undefined);
  assert.equal(refused.said.plex, 'yes');
  assert.ok(refused.lines.includes('user accounts: the box did not say'));
  // A name that is no text, a name too long, and more than 20 accounts: kept as far as it is sound.
  tv.script.accounts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`a${i}`, i === 0 ? 'x'.repeat(200) : `Name ${i}`]));
  const many = await ask(tv, credentials);
  assert.equal(many.said.accounts!.length, 20);
  assert.equal(many.said.accounts![0].name.length, 40);
  assert.ok(many.lines.includes('user accounts: 30 (20 kept)'));
  await tv.stop();
});

test('Open Plex with a chosen profile: the accounts are read, the box is switched to the chosen one, and Plex is opened after the answer; the trace names no account', async () => {
  const { tv, credentials } = await pairedBox({ power: 1 });
  const { done, lines } = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0002' });
  assert.deepEqual(done, { what: 'plex', sent: 'answered', before: 'asleep', after: 'awake', profile: 'switched', wokeFirst: true });
  // A box that stays asleep after the switch is given the eight askings of the settling, and then Plex is opened.
  // Asleep: woken first; awake after the switch at the first asking; then Plex.
  assert.deepEqual(tv.asked, [...OPENING, '_hidC', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchUserAccountsEvent', 'SwitchUserAccountEvent', 'FetchAttentionState', '_launchApp', 'FetchAttentionState', '_sessionStop', '_sessionStop']);
  assert.deepEqual(tv.carried.SwitchUserAccountEvent, { SwitchAccountID: 'acct-0002' });
  assert.deepEqual(tv.switched, ['acct-0002']);
  assert.ok(lines.includes('switched to the chosen account: answered'));
  assert.ok(!/acct-|Profile/.test(lines.join('\n')));
  await tv.stop();
});

test('a chosen profile that is no longer listed is not switched to, a refused or silent switch still opens Plex, and no profile means no account is read', async () => {
  const { tv, credentials } = await pairedBox({ power: 3 });
  const gone = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0009' });
  assert.deepEqual([gone.done.sent, gone.done.profile], ['answered', 'not_listed']);
  assert.ok(gone.lines.includes('the chosen account is not listed now: no switch'));
  assert.deepEqual(tv.switched, []);
  tv.script.refusesSwitch = true;
  const refused = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0001' });
  assert.deepEqual([refused.done.sent, refused.done.profile], ['answered', 'refused']);
  assert.ok(refused.lines.includes('switched to the chosen account: said no'));
  tv.script.refusesSwitch = false;
  tv.script.quietTo = ['SwitchUserAccountEvent'];
  const silent = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0001' }, { stepMs: 100 });
  assert.deepEqual([silent.done.sent, silent.done.profile], ['answered', 'no_answer']);
  assert.ok(silent.lines.includes('switched to the chosen account: no answer'));
  tv.script.quietTo = ['FetchUserAccountsEvent'];
  const unknown = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0001' }, { stepMs: 100 });
  assert.deepEqual([unknown.done.sent, unknown.done.profile], ['answered', 'list_not_come']);
  assert.ok(unknown.lines.includes('the list of accounts did not come: no switch'));
  assert.equal(tv.launched.length, 4, 'Plex was opened every time');
  tv.script.quietTo = [];
  const asked = tv.asked.length;
  const none = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
  assert.equal(none.done.profile, 'none');
  assert.ok(!tv.asked.slice(asked).includes('FetchUserAccountsEvent') && !tv.asked.slice(asked).includes('SwitchUserAccountEvent'));
  // Wake and sleep never switch, whatever is chosen.
  const switches = tv.switched.length;
  await order(tv, credentials, { what: 'wake' });
  assert.equal(tv.switched.length, switches);
  assert.deepEqual(tv.switched, ['acct-0001', 'acct-0001'], 'switched to the chosen account only, once per Open Plex');
  await tv.stop();
});

for (const rule of ['pyatv', 'swapped', 'theirs', 'ours'] as const)
  test(`the session is stopped under the first form of its id that the box finds (the box finds "${rule}"), and the trace says which`, async () => {
    const { tv, credentials } = await pairedBox({ stopRule: rule, boxSid: 4242 });
    const { lines } = await ask(tv, credentials);
    const n = ['pyatv', 'swapped', 'theirs', 'ours'].indexOf(rule) + 1;
    assert.equal(tv.asked.filter((x) => x === '_sessionStop').length, n);
    // The first form is the open implementation's: found there, the trace is as before; any other is named.
    if (n === 1) assert.ok(lines.includes(STOP));
    else {
      assert.ok(lines.includes('_sessionStop: the box said no in N ms (_ec 58809, _ed RPErrorDomain, _em Session not found): keys _rT:number _ed:text(13) _c:dict(0) _x:number _em:text(17) _ec:number _t:number; content none'));
      assert.ok(lines.includes(`_sessionStop: found under form ${n} (${STOP_FORMS[n - 1]})`), lines.join('\n'));
    }
    await tv.stop();
  });

test('a session no form of its id finds is said so after four tries; a stop that fails otherwise is not tried again', async () => {
  const { tv, credentials } = await pairedBox({ stopRule: 'none' });
  const { said, lines } = await ask(tv, credentials);
  assert.equal(said.answered, 3);
  assert.equal(tv.asked.filter((x) => x === '_sessionStop').length, 4);
  assert.ok(lines.includes('_sessionStop: the session was not found under any of the four forms of its id'));
  Object.assign(tv.script, { stopRule: 'pyatv', quietTo: ['_sessionStop'] });
  const quiet = await ask(tv, credentials, { stepMs: 100 });
  assert.equal(tv.asked.filter((x) => x === '_sessionStop').length, 5, 'a stop that got no answer was tried again');
  assert.ok(quiet.lines.includes('_sessionStop: no answer in N ms'), quiet.lines.join('\n'));
  await tv.stop();
});

test('Wake and Put to sleep never send anything about accounts: the whole list of their requests is exactly known', async () => {
  const { tv, credentials } = await pairedBox({ power: 1 });
  for (const what of ['wake', 'sleep'] as const) {
    const from = tv.asked.length;
    await order(tv, credentials, { what } as Order);
    const sent = tv.asked.slice(from).filter((n) => n !== 'FetchAttentionState');
    assert.deepEqual(sent, ['_systemInfo', '_sessionStart', 'TVRCSessionStart', '_hidC', '_sessionStop'], what);
  }
  assert.deepEqual(tv.switched, []);
  await tv.stop();
});

test('a stop refused with any number but "not found" is not tried under another form', async () => {
  const { tv, credentials } = await pairedBox({ noTo: { _sessionStop: 58822 } });
  const { lines } = await ask(tv, credentials);
  assert.equal(tv.asked.filter((x) => x === '_sessionStop').length, 1);
  assert.ok(!lines.some((l) => l.startsWith('_sessionStop (form 2')));
  assert.ok(lines.some((l) => l.startsWith('_sessionStop: the box said no') && l.includes('_ec 58822')), lines.join('\n'));
  await tv.stop();
});

test("the box's answer to the switch is traced without spelling any of its keys", async () => {
  const { tv, credentials } = await pairedBox({ power: 3 });
  // The stand-in's answer to the switch carries a key of the box's own choosing.
  tv.script.switchExtra = { PersonalKeyName: 'x' };
  const { lines } = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0001' });
  const line = lines.find((l) => l.startsWith('SwitchUserAccountEvent: answered'))!;
  assert.ok(line, lines.join('\n'));
  assert.ok(!line.includes('PersonalKeyName'), line);
  assert.match(line, /content 1 entries, not spelled$/);
  await tv.stop();
});

// --- slice 3, pass 2: what an AppleTV11,1 did after an answered switch (report of Nov 17, 09:00) ---------------------------
const PLEX: Order = { what: 'plex', plexId: 'com.plexapp.plex', profile: 'acct-0001' };
/** The requests after the switch, without the session's own at both ends. */
const afterSwitch = (tv: StandInAppleTv) => tv.asked.slice(tv.asked.indexOf('SwitchUserAccountEvent') + 1).filter((n) => n !== '_sessionStop');

test('after an answered switch the box is asked every second whether it is awake, and Plex is opened once it says so', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, switchSettles: 3 });
  const { done, lines } = await order(tv, credentials, PLEX);
  assert.deepEqual(afterSwitch(tv).slice(0, 5), ['FetchAttentionState', 'FetchAttentionState', 'FetchAttentionState', 'FetchAttentionState', '_launchApp']);
  for (let n = 1; n <= 4; n++) assert.ok(lines.some((l) => l.startsWith(`FetchAttentionState (settling, ${n}): the box is`)), String(n));
  assert.ok(!lines.some((l) => l.startsWith('FetchAttentionState (settling, 5)')));
  assert.deepEqual([done.profile, done.sent, tv.launched.length], ['switched', 'answered', 1]);
  await tv.stop();
});

test('a box that does not say it is awake after the switch is asked eight times at most, and Plex is opened all the same', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, switchSettles: 50 });
  const { done, lines } = await order(tv, credentials, PLEX);
  assert.equal(afterSwitch(tv).indexOf('_launchApp'), 8);
  assert.ok(lines.includes('the box did not say it was awake within 8 askings: Plex is opened all the same'), lines.join('\n'));
  assert.deepEqual([done.sent, tv.launched.length], ['answered', 1]);
  await tv.stop();
});

test('after an answered switch a launch the app service refused is tried once more, two seconds later, and never a third time', async () => {
  for (const [refusals, launches, sent] of [[0, 1, 'answered'], [1, 2, 'answered'], [9, 2, 'not_taken_after_switch']] as const) {
    const { tv, credentials } = await pairedBox({ power: 3, launchRefusals: refusals });
    const t0 = Date.now();
    const { done, lines } = await order(tv, credentials, PLEX, { launchGapMs: 300 });
    assert.equal(tv.launched.length, launches, `${refusals} refusals`);
    assert.ok(Date.now() - t0 >= 300 * (launches - 1), 'the tries were not apart');
    for (let n = 1; n <= launches; n++) assert.ok(lines.some((l) => l.startsWith(`_launchApp (try ${n}): `)), `try ${n}`);
    if (refusals) assert.ok(lines.some((l) => l.startsWith('_launchApp (try 1): the box said no in N ms (_ec 1, _ed FBSOpenApplicationServiceErrorDomain)')), lines.join('\n'));
    assert.deepEqual([done.profile, done.sent], ['switched', sent]);
    await tv.stop();
  }
});

test('without an answered switch a refused launch is not tried again, and is "refused"', async () => {
  for (const o of [{ what: 'plex', plexId: 'com.plexapp.plex' }, { ...PLEX, profile: 'acct-0009' }] as Order[]) {
    const { tv, credentials } = await pairedBox({ power: 3, launchRefusals: 9 });
    const { done, lines } = await order(tv, credentials, o, { launchGapMs: 10 });
    assert.deepEqual([tv.launched.length, done.sent, tv.switched.length], [1, 'refused', 0]);
    assert.ok(!lines.some((l) => l.startsWith('FetchAttentionState (settling')));
    await tv.stop();
  }
});

test('after an answered switch a launch refused for any other reason is not tried again, nor one with too little time left', async () => {
  const other = await pairedBox({ power: 3, noTo: { _launchApp: 58822 } });
  const a = await order(other.tv, other.credentials, PLEX);
  assert.deepEqual([other.tv.launched.length, a.done.sent], [1, 'refused']);
  await other.tv.stop();
  const late = await pairedBox({ power: 3, launchRefusals: 9 });
  const b = await order(late.tv, late.credentials, PLEX, { launchGapMs: 5000, wholeMs: 4000 });
  assert.equal(late.tv.launched.length, 1);
  assert.ok(b.lines.includes('_launchApp: no time is left for another try'), b.lines.join('\n'));
  assert.equal(b.done.sent, 'not_taken_after_switch');
  await late.tv.stop();
});

test('a list of one account is still switched to: a box with two profiles listed only one', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, accounts: { 'acct-0001': 'Den Profile' } });
  const { done, lines } = await order(tv, credentials, PLEX);
  assert.deepEqual([tv.switched, done.profile], [['acct-0001'], 'switched']);
  assert.ok(lines.some((l) => l.startsWith('FetchAttentionState (settling, 1): the box is awake')), lines.join('\n'));
  await tv.stop();
});

test('the list of accounts is traced by its count and the kind of each entry, never a name or an id', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, accounts: { 'acct-0001': 'Den Profile', 'acct-0002': 'Study Profile' } });
  const asked = await ask(tv, credentials);
  const { lines } = await order(tv, credentials, PLEX);
  for (const l of [asked.lines, lines]) assert.ok(l.includes('the list of accounts: 2 entries, each a text'), l.join('\n'));
  for (const l of [...asked.lines, ...lines]) assert.ok(!/acct-|Den Profile|Study Profile/.test(l), l);
  await tv.stop();
});

test("a refusal's _eu is traced by its keys and their kinds, and only Apple's own short reason is spelled", async () => {
  const eu = { BSErrorCodeDescription: 'RequestDenied', NSLocalizedFailureReason: 'The request was denied by service delegate (SBMainWorkspace).', NSLocalizedDescription: 'Den Apple TV', SomeOtherKey: 'Den Apple TV', NSUnderlyingError: { NSDebugDescription: 'x' } };
  const { tv, credentials } = await pairedBox({ power: 3, launchRefusals: 9, launchEu: eu });
  const { lines } = await order(tv, credentials, PLEX, { launchGapMs: 10 });
  const line = lines.find((l) => l.startsWith('_launchApp (try 1): its _eu'))!;
  // Only Apple's own keys are spelled; any other key is counted.
  assert.equal(line, '_launchApp (try 1): its _eu: BSErrorCodeDescription:text(13) NSLocalizedFailureReason:text(61) NSLocalizedDescription:text(12) NSUnderlyingError:dict(1) and 1 other');
  assert.ok(lines.includes('_launchApp (try 1): Apple\'s reason: BSErrorCodeDescription "RequestDenied"'), lines.join('\n'));
  // The box's own words never: not the message, not a name under a key that may carry one.
  for (const l of lines) assert.ok(!l.includes('Den Apple TV') && !l.includes('SBMainWorkspace'), l);
  await tv.stop();
});

test('after an answered switch the stop tries our half alone first, and the open implementation\'s form after it', async () => {
  const replaced = await pairedBox({ power: 3, switchReplacesSession: true });
  const a = await order(replaced.tv, replaced.credentials, PLEX);
  assert.equal(replaced.tv.asked.filter((n) => n === '_sessionStop').length, 1);
  assert.ok(a.lines.some((l) => l.startsWith('_sessionStop (form 4: ours alone): answered')), a.lines.join('\n'));
  assert.ok(a.lines.includes('_sessionStop: a switch was answered in this session, so our half alone is tried first'));
  await replaced.tv.stop();
  // A box whose session the switch left as it was: form 4 is not found, the open implementation's form is.
  const kept = await pairedBox({ power: 3 });
  const b = await order(kept.tv, kept.credentials, PLEX);
  assert.equal(kept.tv.asked.filter((n) => n === '_sessionStop').length, 2);
  assert.ok(b.lines.includes("_sessionStop: found under form 1 (the box's half high, ours low, as the open implementation sends it)"), b.lines.join('\n'));
  await kept.tv.stop();
});

test('Open Plex on a box that is asleep, or whose power is not known, wakes it first with the wake key alone and waits until it says it is awake', async () => {
  const asleep = await pairedBox({ power: 1 });
  const a = await order(asleep.tv, asleep.credentials, PLEX);
  assert.deepEqual(asleep.tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  const after = (tv: StandInAppleTv) => tv.asked.slice(tv.asked.indexOf('_hidC'));
  assert.deepEqual(after(asleep.tv).slice(0, 5), ['_hidC', 'FetchAttentionState', 'FetchLaunchableApplicationsEvent', 'FetchUserAccountsEvent', 'SwitchUserAccountEvent']);
  assert.ok(a.lines.includes('the box was not awake: woken first'), a.lines.join('\n'));
  assert.ok(a.lines.some((l) => l.startsWith('FetchAttentionState (waking, 1): the box is awake')));
  assert.deepEqual([a.done.wokeFirst, a.done.profile, a.done.sent, asleep.tv.launched.length], [true, 'switched', 'answered', 1]);
  await asleep.tv.stop();
  // An awake box gets no key at all.
  const awake = await pairedBox({ power: 3 });
  const b = await order(awake.tv, awake.credentials, PLEX);
  assert.deepEqual([awake.tv.keys, b.done.wokeFirst ?? false], [[], false]);
  await awake.tv.stop();
  // Power not known: woken all the same; a box that never says "awake" is asked eight times, and Plex opened all the same.
  const unknown = await pairedBox({ oddTo: ['FetchAttentionState'] });
  const c = await order(unknown.tv, unknown.credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
  assert.deepEqual(unknown.tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  assert.ok(c.lines.includes('the box did not say it was awake within 8 askings after the wake key: Plex is opened all the same'), c.lines.join('\n'));
  assert.equal(unknown.tv.launched.length, 1);
  await unknown.tv.stop();
});

test('a wake key the box refused is said, and Plex is opened all the same', async () => {
  const { tv, credentials } = await pairedBox({ power: 1, noTo: { _hidC: 58822 } });
  const { done, lines } = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
  assert.ok(lines.includes('the box was not awake and did not take the wake key: Plex is opened all the same'), lines.join('\n'));
  assert.deepEqual([done.wokeFirst, tv.launched.length], [false, 1]);
  await tv.stop();
});

// --- the remote (slice 3, pass 2: P7-6) -------------------------------------------------------------------------------------
test("the remote's keys are pyatv's numbers, and one press is one tap: the button down, then up", async () => {
  // pyatv's HidCommand (protocols/companion/api.py), and its _press_button for a single tap (hid_command True, then False).
  assert.deepEqual(REMOTE_KEYS, { up: 1, down: 2, left: 3, right: 4, select: 6, menu: 5, home: 7, play_pause: 14, volume_up: 8, volume_down: 9 });
  const { tv, credentials } = await pairedBox({ power: 3 });
  const lines: string[] = [];
  const link = await CompanionLink.connect(HOME, tv.port, 3000);
  const keys = await pairVerify(link, credentials, 3000, () => {});
  const remote = await RemoteSession.open(link, keys, WHO, { stepMs: 2000, until: Date.now() + 10_000 }, (l) => void lines.push(l));
  for (const key of Object.keys(REMOTE_KEYS) as RemoteKey[]) assert.equal(await remote.press(key, 2000), 'answered', key);
  assert.deepEqual(tv.keys, (Object.values(REMOTE_KEYS) as number[]).flatMap((n) => [{ _hBtS: 1, _hidC: n }, { _hBtS: 2, _hidC: n }]));
  // The session as every other: started before, stopped after; nothing else sent.
  await remote.close(2000);
  link.close();
  assert.deepEqual([...new Set(tv.asked)].sort(), ['TVRCSessionStart', '_hidC', '_sessionStart', '_sessionStop', '_systemInfo']);
  assert.ok(lines.some((l) => l.startsWith('_hidC (select, down): answered in ')) && lines.some((l) => l.startsWith('_hidC (select, up): answered in ')));
  await tv.stop();
});

test('a key press the box refused is not let go of (nothing is down), and one it did not answer is let go of all the same', async () => {
  const refused = await pairedBox({ power: 3, noTo: { _hidC: 58822 } });
  const link = await CompanionLink.connect(HOME, refused.tv.port, 3000);
  const remote = await RemoteSession.open(link, await pairVerify(link, refused.credentials, 3000, () => {}), WHO, { stepMs: 2000, until: Date.now() + 10_000 }, () => {});
  assert.equal(await remote.press('up', 2000), 'refused');
  assert.equal(refused.tv.asked.filter((n) => n === '_hidC').length, 1);
  link.close();
  await refused.tv.stop();
  const quiet = await pairedBox({ power: 3, quietTo: ['_hidC'] });
  const link2 = await CompanionLink.connect(HOME, quiet.tv.port, 3000);
  const remote2 = await RemoteSession.open(link2, await pairVerify(link2, quiet.credentials, 3000, () => {}), WHO, { stepMs: 2000, until: Date.now() + 10_000 }, () => {});
  assert.equal(await remote2.press('up', 200), 'no_answer');
  assert.deepEqual(quiet.tv.keys, [{ _hBtS: 1, _hidC: 1 }, { _hBtS: 2, _hidC: 1 }]);
  link2.close();
  await quiet.tv.stop();
});

test("Apple's reason is spelled only when it has the shape of Apple's codes; a phrase or a one-word name is said by its length, and a key not Apple's is only counted", async () => {
  const cases: [Record<string, unknown>, string | null][] = [
    // A phrase under the first reason key: never printed.
    [{ BSErrorCodeDescription: 'Request denied by delegate' }, "_launchApp (try 1): Apple's reason: BSErrorCodeDescription (a text of 26 letters, not printed)"],
    // A word, but a name: its length only.
    [{ BSErrorCodeDescription: 'Dana' }, "_launchApp (try 1): Apple's reason: BSErrorCodeDescription (a text of 4 letters, not printed)"],
    // Apple's shapes: a code ending in one of its words, or one of the few known codes.
    [{ BSErrorCodeDescription: 'RequestDenied' }, '_launchApp (try 1): Apple\'s reason: BSErrorCodeDescription "RequestDenied"'],
    [{ BSErrorCodeDescription: 'Security' }, '_launchApp (try 1): Apple\'s reason: BSErrorCodeDescription "Security"'],
    [{ BSErrorCodeDescription: 'requestDenied' }, "_launchApp (try 1): Apple's reason: BSErrorCodeDescription (a text of 13 letters, not printed)"],
    // Nothing under a reason key: no line.
    [{ Dana: 'RequestDenied' }, null],
  ];
  for (const [eu, want] of cases) {
    const { tv, credentials } = await pairedBox({ power: 3, launchRefusals: 9, launchEu: eu as never });
    const { lines } = await order(tv, credentials, { what: 'plex', plexId: 'com.plexapp.plex' });
    const got = lines.find((l) => l.startsWith("_launchApp (try 1): Apple's reason")) ?? null;
    assert.equal(got, want, JSON.stringify(eu));
    for (const l of lines) assert.ok(!/Dana|Request denied/.test(l), l);
    if ('Dana' in eu) assert.ok(lines.includes('_launchApp (try 1): its _eu: 1 other'), lines.join('\n'));
    await tv.stop();
  }
});

// --- play a title (A1 to A4; L1 to L3 after the first real tries) ---------------------------------------------------------
const RK = '4242';
const SID = 'abcdef0123456789';
const LINK = { form: 'a', url: `plex://play/?metadataKey=%2Flibrary%2Fmetadata%2F${RK}&metadataType=1&server=${SID}` };
const PLAY: Order = { what: 'play', plexId: 'com.plexapp.plex', link: LINK, warm: false };

test('Play opens Plex plain first, lets it settle, reads the power, and only then sends the one link; nothing after it but the power question', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, opensLinks: ['plex://play/'] });
  const { done, lines } = await order(tv, credentials, PLAY, { playSettleColdMs: 400, playSettleWarmMs: 100 });
  assert.deepEqual(tv.launched, ['com.plexapp.plex', LINK.url]);
  assert.ok(tv.launchTimes[1] - tv.launchTimes[0] >= 400, `the link came ${tv.launchTimes[1] - tv.launchTimes[0]} ms after the launch`);
  const at = tv.asked.indexOf('_launchApp');
  assert.deepEqual(tv.asked.slice(at, at + 3), ['_launchApp', 'FetchAttentionState', '_launchApp']);
  assert.deepEqual(tv.keys, [], 'a key was sent');
  assert.deepEqual([done.sent, done.link], ['answered', 'a']);
  assert.ok(lines.includes('Plex was opened (a cold start): settling 0.4 s before the link'), lines.join('\n'));
  assert.ok(lines.some((l) => l.startsWith('FetchAttentionState (before the link): the box is awake')));
  assert.ok(lines.some((l) => l.startsWith('_launchApp (link, form a): answered')));
  for (const l of lines) assert.ok(!l.includes(RK) && !l.includes(SID) && !l.includes('plex://'), l);
  await tv.stop();
});

test('Play settles less when Plex was opened by CineHarbor a short while ago', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, opensLinks: ['plex://play/'] });
  const { lines } = await order(tv, credentials, { ...PLAY, warm: true }, { playSettleColdMs: 2000, playSettleWarmMs: 100 });
  assert.ok(tv.launchTimes[1] - tv.launchTimes[0] < 1500);
  assert.ok(lines.includes('Plex was opened (it was open a short while ago): settling 0.1 s before the link'), lines.join('\n'));
  await tv.stop();
});

test('a link the box refused or did not answer is the end of the tap: no other form; and no link when Plex itself did not open', async () => {
  const refused = await pairedBox({ power: 3 });
  const a = await order(refused.tv, refused.credentials, PLAY, { playSettleColdMs: 50 });
  assert.deepEqual(refused.tv.launched, ['com.plexapp.plex', LINK.url]);
  assert.deepEqual([a.done.sent, a.done.link], ['answered', null]);
  await refused.tv.stop();
  const plexRefused = await pairedBox({ power: 3, refusesOrders: true });
  const b = await order(plexRefused.tv, plexRefused.credentials, PLAY, { playSettleColdMs: 50 });
  assert.deepEqual(plexRefused.tv.launched, ['com.plexapp.plex']);
  assert.deepEqual([b.done.sent, b.done.link], ['refused', undefined]);
  await plexRefused.tv.stop();
});

test('Play wakes a sleeping box first and switches to the chosen profile before Plex is opened, as Open Plex does', async () => {
  const { tv, credentials } = await pairedBox({ power: 1, opensLinks: ['plex://play/'] });
  const { done } = await order(tv, credentials, { ...PLAY, profile: 'acct-0001' }, { playSettleColdMs: 50 });
  assert.deepEqual(tv.keys, [{ _hBtS: 2, _hidC: 13 }]);
  assert.deepEqual(tv.switched, ['acct-0001']);
  assert.deepEqual([done.wokeFirst, done.profile, done.link, tv.launched], [true, 'switched', 'a', ['com.plexapp.plex', LINK.url]]);
  await tv.stop();
});

test('Play never opens anything while Plex is not listed', async () => {
  const { tv, credentials } = await pairedBox({ power: 3, apps: { 'com.example.films': 'Films' }, opensLinks: ['plex://'] });
  const { done } = await order(tv, credentials, PLAY, { playSettleColdMs: 50 });
  assert.deepEqual([done.sent, tv.launched], ['not_listed', []]);
  await tv.stop();
});

