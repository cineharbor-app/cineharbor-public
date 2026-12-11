// The page's picture of the VPN (web/src/vpnpicture.ts): who may write it, and "not known" after a request of the
// VPN form or the country picker got no answer (docs/STATE-MACHINES.md 13.3). Plain: home and the clock are fakes.
// Every key here is made up; none is ever sent by these tests (the picture never holds one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeVpnPicture, isRefusal, endedSays, ENDED_OK_MS, speaksForBothCopies, placeOffered } from '../../web/src/vpnpicture.ts';

const AIRVPN = { provider: 'other', otherProvider: 'airvpn', serverCountries: 'Netherlands' };
const MULLVAD = { provider: 'other', otherProvider: 'mullvad', serverCountries: 'Sweden' };
const read = (vpn, tag, extra = {}) => ({ vpn, hasKey: true, hasPresharedKey: true, hasNordToken: false, keyFor: `other:${vpn.otherProvider}`, tag, held: [], ...extra });
class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** A clock that moves only when told, with the timers of the picture on it. */
function fakeClock() {
  let now = 1_000_000;
  let timers = [];
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => (timers = timers.filter((x) => x !== t)),
    /** Moves the clock on by `ms`, running each timer that falls due. */
    async pass(ms) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
        await tick();
      }
      now = end;
    },
    pending: () => timers.length,
  };
}
const tick = () => new Promise((r) => setImmediate(r));

/** Home's answers, held until the test answers them, in the order asked. */
function fakeHome() {
  const asked = [];
  const ask = (kind) => (body, signal) =>
    new Promise((resolve, reject) => {
      const a = { kind, body, signal, resolve, reject };
      asked.push(a);
    });
  return {
    asked,
    io: { read: (signal) => ask('read')(undefined, signal), use: ask('use') },
    /** The oldest request not answered yet, of this kind. */
    next: (kind) => {
      const i = asked.findIndex((a) => a.kind === kind && !a.done);
      assert.ok(i >= 0, `a ${kind} was asked`);
      asked[i].done = true;
      return asked[i];
    },
    open: (kind) => asked.filter((a) => a.kind === kind && !a.done).length,
  };
}

function setUp() {
  const clock = fakeClock();
  const home = fakeHome();
  const pic = makeVpnPicture({ ...home.io, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { clock, home, pic, snap: () => pic.snapshot() };
}
const body = (tag, on, vpn = MULLVAD) => ({ tag, on, vpn });

test('only the latest VPN read or request writes the picture: a read begun earlier that answers later writes nothing', async () => {
  const { home, pic, snap } = setUp();
  pic.watch();
  const first = home.next('read');
  const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form');
  first.resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.equal(snap().pic, null, 'the read begun before the request writes nothing');
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-1'));
  assert.equal((await sent).kind, 'ok');
  assert.deepEqual(snap().pic.vpn, MULLVAD);
  assert.equal(snap().fresh, true);
});

test('no read is begun while a request is out, and only one request is out at a time', async () => {
  const { home, pic, snap } = setUp();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form');
  assert.equal(snap().sending, 'form');
  assert.equal(await pic.use(body('tag-mullvad-2', 'tag-airvpn-0'), 'picker'), null, 'a second request is not sent');
  pic.watch();
  assert.equal(home.open('read'), 0, 'no read while the request is out');
  assert.equal(home.open('use'), 1);
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-1'));
  await sent;
  assert.equal(snap().sending, null);
});

test('a refusal of home is told from no answer: only home\'s own codes are refusals, every 5xx without one and anything else is no answer', () => {
  assert.equal(isRefusal(new ApiError(409, 'vpn_changed')), true);
  assert.equal(isRefusal(new ApiError(409, 'key_missing')), true);
  assert.equal(isRefusal(new ApiError(400, 'private_key_invalid')), true);
  assert.equal(isRefusal(new ApiError(400, 'bad_request')), true);
  assert.equal(isRefusal(new ApiError(503, 'nordvpn_unreachable')), true, 'NordVPN did not answer: home stored nothing');
  assert.equal(isRefusal(new ApiError(502, '502')), false, 'a bare 502 of the tunnel');
  assert.equal(isRefusal(new ApiError(500, 'Internal Server Error')), false, 'home may have stored before it failed');
  assert.equal(isRefusal(new ApiError(500, 'vpn_changed')), false, 'a code with the wrong status is not the route\'s');
  assert.equal(isRefusal(new ApiError(404, 'no_route')), false);
  assert.equal(isRefusal(new TypeError('Failed to fetch')), false);
  assert.equal(isRefusal(new SyntaxError('Unexpected end of JSON input')), false, 'an answer that cannot be read');
});

async function lostRequest(error = new TypeError('Failed to fetch')) {
  const s = setUp();
  s.pic.watch();
  s.home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  const b = body('tag-mullvad-1', 'tag-airvpn-0');
  const sent = s.pic.use(b, 'form');
  s.home.next('use').reject(error);
  assert.equal((await sent).kind, 'noAnswer');
  assert.deepEqual(s.snap().lost?.body, b, 'what is stored is not known');
  return { ...s, b };
}

test('after no answer a read every 10 seconds; one that shows the request\'s own tag ends "not known" as taken', async () => {
  const { clock, home, snap } = await lostRequest(new ApiError(502, '502'));
  await clock.pass(10_000);
  home.next('read').resolve(read(MULLVAD, 'tag-mullvad-1'));
  await tick();
  assert.equal(snap().lost, null);
  assert.deepEqual(snap().decided && { tag: snap().decided.tag, taken: snap().decided.taken }, { tag: 'tag-mullvad-1', taken: true });
  assert.deepEqual(snap().pic.vpn, MULLVAD);
  assert.equal(clock.pending(), 0, 'no more reads');
});

test('a read with another tag decides nothing before 20 seconds after the page gave up, and decides "not taken" after them', async () => {
  const { clock, home, snap } = await lostRequest();
  await clock.pass(10_000);
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.notEqual(snap().lost, null, 'a read begun 10 seconds after decides nothing');
  assert.equal(snap().decided, null);
  await clock.pass(10_000);
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.equal(snap().lost, null);
  assert.equal(snap().decided.taken, false);
  assert.deepEqual(snap().pic.vpn, AIRVPN, 'the picture is that read');
});

test('after no answer, a read that shows a tag neither the request\'s own nor the one it was made on decides at once: somebody else wrote', async () => {
  const { clock, home, snap } = await lostRequest();
  await clock.pass(10_000);
  home.next('read').resolve(read(AIRVPN, 'tag-other-device'));
  await tick();
  assert.equal(snap().lost, null, 'before the 20 seconds: this request can no longer land (home\'s tag moved on)');
  assert.deepEqual({ taken: snap().decided.taken, how: snap().decided.how }, { taken: false, how: 'changed' });
  assert.equal(snap().pic.tag, 'tag-other-device');
});

test('"not saved" is the read past the 20 seconds that still shows the tag the request was made on', async () => {
  const { clock, home, snap } = await lostRequest();
  await clock.pass(10_000);
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.equal(snap().decided, null, 'before the 20 seconds the request may still land');
  await clock.pass(10_000);
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.deepEqual({ taken: snap().decided.taken, how: snap().decided.how }, { taken: false, how: 'notSaved' });
});

test('a read that fails meanwhile keeps "not known" and the reads go on', async () => {
  const { clock, home, snap } = await lostRequest();
  await clock.pass(10_000);
  home.next('read').reject(new TypeError('Failed to fetch'));
  await tick();
  assert.equal(snap().readFailed, true);
  assert.notEqual(snap().lost, null);
  await clock.pass(10_000);
  home.next('read').resolve(read(MULLVAD, 'tag-mullvad-1'));
  await tick();
  assert.equal(snap().lost, null);
  assert.equal(snap().readFailed, false);
});

test('the very same request again: an ok answer ends "not known"; no answer again starts the 20 seconds anew', async () => {
  const { clock, home, pic, snap, b } = await lostRequest();
  await clock.pass(15_000);
  const again = pic.use(b, 'form');
  home.next('use').reject(new TypeError('Failed to fetch'));
  assert.equal((await again).kind, 'noAnswer');
  await clock.pass(10_000);
  // 25 seconds after the first give-up, 10 after the second: decides nothing.
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.notEqual(snap().lost, null);
  const third = pic.use(b, 'form');
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-1'));
  assert.equal((await third).kind, 'ok');
  assert.equal(snap().lost, null);
});

test('a "changed elsewhere" answer to the same request again ends "not known" and reads what is stored; another refusal does not', async () => {
  const { home, pic, snap, b } = await lostRequest();
  const again = pic.use(b, 'form');
  home.next('use').reject(new ApiError(503, 'nordvpn_unreachable'));
  assert.deepEqual(await again, { kind: 'refused', code: 'nordvpn_unreachable' });
  assert.notEqual(snap().lost, null, 'the first copy may still be waiting for NordVPN at home');
  const third = pic.use(b, 'form');
  home.next('use').reject(new ApiError(409, 'vpn_changed'));
  assert.deepEqual(await third, { kind: 'refused', code: 'vpn_changed' });
  assert.equal(snap().lost, null);
  assert.equal(snap().fresh, false, 'the picture is old until the read is in');
  home.next('read').resolve(read(AIRVPN, 'tag-other-device'));
  await tick();
  assert.equal(snap().fresh, true);
  assert.equal(snap().pic.tag, 'tag-other-device');
});

test('the same request again, refused while the first copy\'s fate is not known: only a refusal for what the request holds speaks for both copies and is kept for the row; "NordVPN did not answer" is not', async () => {
  assert.equal(speaksForBothCopies('nordvpn_unreachable'), false, 'the first copy may still be waiting for NordVPN at home');
  assert.equal(speaksForBothCopies('vpn_changed'), false, 'the first copy may have been stored before the other write');
  for (const code of ['nordvpn_token_invalid', 'private_key_invalid', 'preshared_key_invalid', 'key_required', 'provider_required', 'bad_request', 'key_missing'])
    assert.equal(speaksForBothCopies(code), true, code);
  for (const [status, code, kept] of [[503, 'nordvpn_unreachable', false], [400, 'nordvpn_token_invalid', true]]) {
    const { pic, home, snap, b } = await lostRequest();
    // Sent again, and its card is gone by the time home answers.
    const again = pic.use(b, 'form', () => false);
    home.next('use').reject(new ApiError(status, code));
    assert.deepEqual(await again, { kind: 'refused', code });
    assert.notEqual(snap().lost, null, `${code}: not known still`);
    if (kept) assert.deepEqual({ kind: snap().ended?.kind, code: snap().ended?.code }, { kind: 'refused', code }, `${code}: said under the row`);
    else assert.equal(snap().ended, null, `${code}: nothing of its own under the row`);
  }
});

test('a read that fails says so and is made again every 10 seconds while a screen watches, and not after it is left', async () => {
  const { clock, home, pic, snap } = setUp();
  const stop = pic.watch();
  home.next('read').reject(new TypeError('Failed to fetch'));
  await tick();
  assert.equal(snap().readFailed, true);
  await clock.pass(10_000);
  home.next('read').reject(new TypeError('Failed to fetch'));
  await tick();
  stop();
  await clock.pass(30_000);
  assert.equal(home.open('read'), 0, 'no read once nothing watches');
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.equal(snap().readFailed, false);
});

test('"key missing" makes a read; other refusals leave the picture as it was', async () => {
  const { home, pic, snap } = setUp();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  const one = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form');
  home.next('use').reject(new ApiError(400, 'private_key_invalid'));
  assert.deepEqual(await one, { kind: 'refused', code: 'private_key_invalid' });
  assert.equal(home.open('read'), 0);
  assert.equal(snap().fresh, true);
  const two = pic.use(body('tag-mullvad-2', 'tag-airvpn-0'), 'picker');
  home.next('use').reject(new ApiError(409, 'key_missing'));
  assert.deepEqual(await two, { kind: 'refused', code: 'key_missing' });
  assert.equal(home.open('read'), 1);
});

test('a request that waits longer than 30 seconds is given up: no answer', async () => {
  const { clock, home, pic, snap } = setUp();
  const sent = pic.use(body('tag-mullvad-1', null), 'form');
  const asked = home.next('use');
  asked.signal.addEventListener('abort', () => asked.reject(new DOMException('aborted', 'AbortError')));
  await clock.pass(30_000);
  assert.equal((await sent).kind, 'noAnswer');
  assert.notEqual(snap().lost, null);
});

test('a request that ends after its card is gone: how it ended is kept for the row, with the time of its answer, until another begins, and a read follows when a screen began to watch meanwhile', async () => {
  const { clock, home, pic, snap } = setUp();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  let there = true;
  const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form', () => there);
  // Settings is left and opened again while the request is out: no read can begin yet.
  there = false;
  pic.watch();
  assert.equal(home.open('read'), 0);
  home.next('use').reject(new ApiError(503, 'nordvpn_unreachable'));
  await sent;
  assert.deepEqual(snap().ended, { who: 'form', kind: 'refused', code: 'nordvpn_unreachable', at: clock.now() });
  assert.equal(home.open('read'), 1, 'the read the new screen wanted is made now');
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.equal(snap().fresh, true, 'Change and the picker come back with it');
  pic.forgetEnded();
  assert.equal(snap().ended, null, 'Settings left: said');
  // An ending whose card is still there is the card's own.
  const two = pic.use(body('tag-mullvad-2', 'tag-airvpn-0'), 'picker', () => true);
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-2', { held: ['stop_everything'] }));
  await two;
  assert.equal(snap().ended, null);
  // A request that begins clears the last one's.
  const three = pic.use(body('tag-mullvad-3', 'tag-mullvad-2'), 'picker', () => false);
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-3', { held: ['stop_everything'] }));
  await three;
  assert.deepEqual(snap().ended, { who: 'picker', kind: 'ok', held: ['stop_everything'], at: clock.now() });
  const four = pic.use(body('tag-mullvad-4', 'tag-mullvad-3'), 'picker', () => true);
  assert.equal(snap().ended, null, 'another request began');
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-4'));
  await four;
});

test('the tag, the time, who sent it and the tag it was made on of a request that is out or got no answer outlive a reload, and nothing else does; a reload makes it "not known" again', async () => {
  const kept = { v: null };
  const keep = { load: () => kept.v, save: (v) => (kept.v = v) };
  const clock = fakeClock();
  const home = fakeHome();
  const pic = makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  const sent = pic.use({ ...body('tag-mullvad-1', 'tag-airvpn-0'), wireguardPrivateKey: 'K'.repeat(43) + '=' }, 'form');
  assert.deepEqual(JSON.parse(kept.v), { tag: 'tag-mullvad-1', at: null, sent: clock.now(), who: 'form', on: 'tag-airvpn-0' }, 'out: its tag, no time of giving up yet, the time it went out, who sent it, the tag it was made on, and nothing else');
  // The page is loaded again while home still works on it: a new picture, on the same storage.
  await clock.pass(5_000);
  const again = makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  assert.deepEqual(again.snapshot().lost && { tag: again.snapshot().lost.tag, gaveUpAt: again.snapshot().lost.gaveUpAt }, { tag: 'tag-mullvad-1', gaveUpAt: clock.now() }, 'given up at the reload');
  again.start();
  await clock.pass(10_000);
  home.asked.filter((a) => a.kind === 'read' && !a.done).at(-1).resolve(read(MULLVAD, 'tag-mullvad-1'));
  await tick();
  assert.equal(again.snapshot().decided.how, 'taken');
  assert.equal(kept.v, null, 'decided: nothing kept');
  // No answer: its tag and the time the page gave up, and still nothing else.
  home.next('use').reject(new TypeError('Failed to fetch'));
  await sent;
  assert.deepEqual(Object.keys(JSON.parse(kept.v)).sort(), ['at', 'on', 'tag', 'who']);
  assert.ok(!kept.v.includes('K'.repeat(43)), 'never a key');
});

test('a restored request remembers who sent it: a pick of the country picker is the picker\'s after a reload', async () => {
  const kept = { v: null };
  const keep = { load: () => kept.v, save: (v) => (kept.v = v) };
  const clock = fakeClock();
  const home = fakeHome();
  const make = () => makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const pic = make();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  void pic.use({ tag: 'tag-place-1', on: 'tag-airvpn-0', place: { serverCountries: 'Israel' } }, 'picker');
  assert.deepEqual(JSON.parse(kept.v), { tag: 'tag-place-1', at: null, sent: clock.now(), who: 'picker', on: 'tag-airvpn-0' });
  const again = make();
  assert.equal(again.snapshot().lost.who, 'picker');
  again.start();
  await clock.pass(10_000);
  home.asked.filter((a) => a.kind === 'read' && !a.done).at(-1).resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  await clock.pass(10_000);
  home.asked.filter((a) => a.kind === 'read' && !a.done).at(-1).resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  assert.deepEqual({ who: again.snapshot().decided.who, how: again.snapshot().decided.how }, { who: 'picker', how: 'notSaved' });
  // Anything else kept there (an older page's entry) counts as the form's.
  kept.v = JSON.stringify({ tag: 'tag-old-0001', at: clock.now() });
  assert.equal(make().snapshot().lost.who, 'form');
  kept.v = JSON.stringify({ tag: 'tag-old-0001', at: clock.now(), who: 'somebody' });
  assert.equal(make().snapshot().lost.who, 'form');
});

test('a restored request remembers the tag it was made on: after a reload another device\'s tag decides "changed" at once, as without a reload', async () => {
  const kept = { v: null };
  const keep = { load: () => kept.v, save: (v) => (kept.v = v) };
  const clock = fakeClock();
  const home = fakeHome();
  const make = () => makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const pic = make();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  void pic.use({ tag: 'tag-place-1', on: 'tag-airvpn-0', place: { serverCountries: 'Israel' } }, 'picker');
  const again = make();
  assert.equal(again.snapshot().lost.on, 'tag-airvpn-0');
  again.watch();
  // The first read after the reload, long before the 20 seconds: another device's tag.
  home.asked.filter((a) => a.kind === 'read' && !a.done).at(-1).resolve(read(MULLVAD, 'tag-other-device'));
  await tick();
  assert.deepEqual({ who: again.snapshot().decided?.who, how: again.snapshot().decided?.how }, { who: 'picker', how: 'changed' });
  assert.equal(kept.v, null, 'decided: nothing kept');
  // Made on no tag at all (nothing was ever stored): kept as such, so any tag decides at once too.
  kept.v = JSON.stringify({ tag: 'tag-first-001', at: clock.now(), who: 'form', on: null });
  assert.equal(make().snapshot().lost.on, null);
  // An entry of a page from before this one has no `on`: not known, decided by its own tag or the 20 seconds only.
  kept.v = JSON.stringify({ tag: 'tag-old-0001', at: clock.now(), who: 'form' });
  assert.equal(make().snapshot().lost.on, undefined);
  kept.v = JSON.stringify({ tag: 'tag-old-0001', at: clock.now(), who: 'form', on: 42 });
  assert.equal(make().snapshot().lost.on, undefined, 'not a tag: not known');
});

// An entry can be found long after its request: session storage is kept per tab and per address, and the Android app
// moves the page between home's two addresses in one tab (docs/STATE-MACHINES.md 13.19).
const THREE_MINUTES = 3 * 60_000;
const HOURS_5 = 5 * 3600_000;
/** A picture made on a store that holds `entry` (made from the clock's time now), on its own fake home. */
function loadedWith(clock, entry) {
  const home = fakeHome();
  const kept = { v: JSON.stringify(entry) };
  const keep = { load: () => kept.v, save: (v) => (kept.v = v) };
  const pic = makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  return { home, kept, pic, snap: () => pic.snapshot() };
}

for (const [kind, entry] of [
  ['one still out, sent five hours ago', (t) => ({ tag: 'tag-mullvad-1', at: null, sent: t, who: 'form', on: 'tag-airvpn-0' })],
  ['one with no answer, given up five hours ago', (t) => ({ tag: 'tag-mullvad-1', at: t, who: 'form', on: 'tag-airvpn-0' })],
]) {
  test(`a request kept more than three minutes ago is not brought back: nothing is not known, nothing is decided or said, and the entry is gone (${kind})`, async () => {
    for (const [what, tag] of [['its own tag', 'tag-mullvad-1'], ['another tag', 'tag-other-dev'], ['the tag it was made on', 'tag-airvpn-0']]) {
      const clock = fakeClock();
      const made = entry(clock.now());
      await clock.pass(HOURS_5);
      const { home, kept, pic, snap } = loadedWith(clock, made);
      assert.equal(snap().lost, null, `${what}: nothing is not known`);
      assert.equal(kept.v, null, `${what}: the entry is gone as soon as the picture is made`);
      // No screen watches: nothing is asked of home because of it.
      pic.start();
      await clock.pass(60_000);
      assert.equal(home.asked.length, 0, `${what}: no read is begun for it`);
      // Settings opens: its own read, which shows this tag, decides nothing and keeps nothing for the row.
      pic.watch();
      home.next('read').resolve(read(MULLVAD, tag));
      await tick();
      assert.deepEqual({ lost: snap().lost, decided: snap().decided, ended: snap().ended }, { lost: null, decided: null, ended: null }, `${what}: nothing decided or said`);
      assert.equal(snap().pic.tag, tag, `${what}: the row shows what is stored`);
      await clock.pass(60_000);
      assert.equal(home.asked.length, 1, `${what}: no read after it`);
      assert.equal(kept.v, null);
    }
  });
}

test('an entry is brought back up to exactly three minutes after its time and not one millisecond more; one from the future (the clock went back) and one with no time at all (a page from before) are brought back as before', async () => {
  const clock = fakeClock();
  const t = clock.now();
  const out = (sent) => ({ tag: 'tag-mullvad-1', at: null, sent, who: 'form', on: 'tag-airvpn-0' });
  const noAnswer = (at) => ({ tag: 'tag-mullvad-1', at, who: 'form', on: 'tag-airvpn-0' });
  const lostOf = (entry) => {
    const { kept, snap } = loadedWith(clock, entry);
    return { lost: snap().lost && { tag: snap().lost.tag, gaveUpAt: snap().lost.gaveUpAt }, kept: kept.v };
  };
  // Out: given up at the load, whatever its age (a request still inside the page's own 30 seconds may still land).
  assert.deepEqual(lostOf(out(t - THREE_MINUTES)), { lost: { tag: 'tag-mullvad-1', gaveUpAt: t }, kept: JSON.stringify(out(t - THREE_MINUTES)) }, 'out, exactly three minutes: brought back');
  assert.deepEqual(lostOf(out(t - THREE_MINUTES - 1)), { lost: null, kept: null }, 'out, one millisecond more: not');
  // No answer: given up at its own time.
  assert.deepEqual(lostOf(noAnswer(t - THREE_MINUTES)).lost, { tag: 'tag-mullvad-1', gaveUpAt: t - THREE_MINUTES }, 'no answer, exactly three minutes: brought back');
  assert.deepEqual(lostOf(noAnswer(t - THREE_MINUTES - 1)), { lost: null, kept: null }, 'no answer, one millisecond more: not');
  // The clock went back: a time in the future is brought back, as before.
  assert.deepEqual(lostOf(out(t + HOURS_5)).lost, { tag: 'tag-mullvad-1', gaveUpAt: t }, 'out, sent "later": brought back');
  assert.deepEqual(lostOf(noAnswer(t + HOURS_5)).lost, { tag: 'tag-mullvad-1', gaveUpAt: t + HOURS_5 }, 'no answer, given up "later": brought back');
  // No time at all: an entry of a page from before this field, still out. Given up now.
  assert.deepEqual(lostOf({ tag: 'tag-mullvad-1', at: null, who: 'form', on: 'tag-airvpn-0' }).lost, { tag: 'tag-mullvad-1', gaveUpAt: t }, 'no time: brought back');
  assert.deepEqual(lostOf({ tag: 'tag-mullvad-1', at: null, sent: 'yesterday', who: 'form' }).lost, { tag: 'tag-mullvad-1', gaveUpAt: t }, 'a time that is not a number: no time');
});

test('a request out when the app moved the page to home\'s other address: the page there knows nothing; back on the first address five hours later nothing is said about it, and back within forty seconds it is decided "taken"', async () => {
  for (const [after, decided] of [[HOURS_5, null], [40_000, 'taken']]) {
    const clock = fakeClock();
    const homeStore = { v: null };
    const outsideStore = { v: null };
    const onAddress = (store) => {
      const home = fakeHome();
      const keep = { load: () => store.v, save: (v) => (store.v = v) };
      return { home, pic: makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }) };
    };
    // On the home address: Settings read, then a change sent; home takes it, the answer never reaches this page.
    const first = onAddress(homeStore);
    first.pic.watch();
    first.home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    void first.pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form');
    assert.equal(JSON.parse(homeStore.v).sent, clock.now(), 'the time it went out is kept while it is out');
    // The app moves the page to the outside address (another store): nothing is known there.
    const outside = onAddress(outsideStore);
    assert.equal(outside.pic.snapshot().lost, null, 'outside: nothing is not known');
    await clock.pass(after);
    // Back on the home address: the page comes back on Settings.
    const back = onAddress(homeStore);
    back.pic.start();
    back.pic.watch();
    back.home.next('read').resolve(read(MULLVAD, 'tag-mullvad-1'));
    await tick();
    const s = back.pic.snapshot();
    assert.equal(s.decided?.how ?? null, decided, `after ${after / 1000} s`);
    assert.equal(s.lost, null);
    assert.equal(s.ended, null, 'nothing kept for the row');
    assert.equal(homeStore.v, null, 'nothing kept in the store');
  }
});

test('a "not taken" decided while no card of its kind is on the screen is kept for the row like a refusal; a card that is there says it itself', async () => {
  for (const [who, cardThere] of [['form', false], ['picker', false], ['form', true], ['picker', true]]) {
    const { clock, home, pic, snap } = setUp();
    pic.watch();
    home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    const detach = cardThere ? pic.attach(who) : () => {};
    // The other kind of card being there does not count.
    const other = pic.attach(who === 'form' ? 'picker' : 'form');
    const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), who);
    home.next('use').reject(new TypeError('Failed to fetch'));
    await sent;
    await clock.pass(10_000);
    home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    await clock.pass(10_000);
    home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    assert.equal(snap().decided?.how, 'notSaved', `${who}, card there: ${cardThere}`);
    if (cardThere) assert.equal(snap().ended, null, `${who}: its card says it`);
    else assert.deepEqual(snap().ended, { who, kind: 'notSaved', at: clock.now() }, `${who}: kept for the row`);
    // Said whenever Settings is opened next, an hour later too, on one visit.
    if (!cardThere) {
      assert.equal(endedSays(snap().ended, clock.now() + 3_600_000), true);
      pic.forgetEnded();
      assert.equal(snap().ended, null);
    }
    detach();
    other();
  }
});

test('a "changed" decided while no card of its kind is on the screen is kept for the row as a "not taken" is; a card that is there says it itself; a "taken" is not kept', async () => {
  for (const [who, cardThere] of [['form', false], ['picker', false], ['form', true], ['picker', true]]) {
    const { home, pic, snap } = setUp();
    pic.watch();
    home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    const detach = cardThere ? pic.attach(who) : () => {};
    const other = pic.attach(who === 'form' ? 'picker' : 'form');
    const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), who);
    home.next('use').reject(new TypeError('Failed to fetch'));
    await sent;
    // Another device wrote (home may have taken it before, or not): decided at once, at the next read.
    pic.read();
    home.next('read').resolve(read(MULLVAD, 'tag-other-device'));
    await tick();
    const why = `${who}, card there: ${cardThere}`;
    assert.equal(snap().decided?.how, 'changed', why);
    if (cardThere) assert.equal(snap().ended, null, `${why}: its card says it`);
    else {
      assert.equal(snap().ended?.who, who, why);
      assert.equal(snap().ended?.kind, 'changed', `${why}: kept for the row`);
      assert.equal(endedSays(snap().ended, Date.now() + 3_600_000), true, 'said whenever Settings is opened next');
      pic.forgetEnded();
      assert.equal(snap().ended, null);
    }
    detach();
    other();
  }
  // A "taken" decided while the card is gone stays unsaid.
  const { home, pic, snap } = setUp();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form');
  home.next('use').reject(new TypeError('Failed to fetch'));
  await sent;
  pic.read();
  home.next('read').resolve(read(MULLVAD, 'tag-mullvad-1'));
  await tick();
  assert.equal(snap().decided?.how, 'taken');
  assert.equal(snap().ended, null);
});

// "Somebody else changed the VPN meanwhile" is one ending, said once: by the card that sent it when that card is on the
// screen with the picture that follows, otherwise under the row (13.3, the tables of endings).
const NORD = { provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Zurich' };
const nordRead = (tag, vpn = NORD, extra = {}) => read(vpn, tag, { keyFor: 'nordvpn', hasPresharedKey: false, hasNordToken: true, ...extra });
/** Choices another device may store over a NordVPN pick, and whether the picker stays with them. */
const AFTER = [
  ['"no VPN"', { provider: 'none' }, {}, false],
  ['a provider whose own key is not stored', MULLVAD, {}, false],
  ['a provider whose key is not known', NORD, { keyFor: 'unknown' }, false],
  ['another city', { ...NORD, serverCity: 'Geneva' }, {}, true],
];

test('the country picker is offered by one rule: before the first read by the copy, while the picture is not fresh for any provider that takes a key, and with a fresh one only for a provider whose own key is stored', () => {
  const none = { provider: 'none' };
  assert.equal(placeOffered(null, false, NORD), true, 'before the first read: the copy takes a key');
  assert.equal(placeOffered(null, false, none), false, 'before the first read: the copy takes none');
  assert.equal(placeOffered(null, true, MULLVAD), true);
  for (const [what, vpn, extra, stays] of AFTER) {
    const r = nordRead('tag-x-000001', vpn, extra);
    assert.equal(placeOffered(r, true, NORD), stays, `fresh, ${what}`);
    assert.equal(placeOffered(r, false, NORD), vpn.provider !== 'none', `not fresh, ${what}: any provider that takes a key`);
    assert.equal(placeOffered(r, true, none), stays, `fresh, ${what}: the copy counts only before the first read`);
  }
  assert.equal(placeOffered(read(AIRVPN, 'tag-x-000001', { hasPresharedKey: false }), true, AIRVPN), false, 'AirVPN without its preshared key');
});

test('a "changed" decided by a read that also takes the picker away is kept for the row; one whose picture keeps the picker is the picker\'s own', async () => {
  for (const [what, vpn, extra, stays] of AFTER) {
    const { home, pic, snap } = setUp();
    pic.watch();
    home.next('read').resolve(nordRead('tag-nord-0001'));
    await tick();
    const detach = pic.attach('picker');
    const sent = pic.use({ tag: 'tag-place-01', on: 'tag-nord-0001', place: { serverCountries: 'Israel' } }, 'picker');
    home.next('use').reject(new TypeError('Failed to fetch'));
    await sent;
    pic.read();
    home.next('read').resolve(nordRead('tag-other-device', vpn, extra));
    await tick();
    assert.equal(snap().decided?.how, 'changed', what);
    if (stays) assert.equal(snap().ended, null, `${what}: the picker stays and says it`);
    else assert.deepEqual({ who: snap().ended?.who, kind: snap().ended?.kind }, { who: 'picker', kind: 'changed' }, `${what}: the picker goes, the row says it`);
    detach();
  }
});

test('a "not taken" decided by a read that also takes the picker away is kept for the row', async () => {
  // A pick restored after a reload without the tag it was made on (an entry of a page from before): decided by the 20
  // seconds alone, so the read may show another choice under another tag.
  const clock = fakeClock();
  const home = fakeHome();
  const keep = { load: () => JSON.stringify({ tag: 'tag-old-0001', at: clock.now(), who: 'picker' }), save: () => {} };
  const pic = makeVpnPicture({ ...home.io, keep, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const detach = pic.attach('picker');
  await clock.pass(20_000);
  pic.watch();
  home.asked.filter((a) => a.kind === 'read' && !a.done).at(-1).resolve(nordRead('tag-other-device', { provider: 'none' }));
  await tick();
  assert.equal(pic.snapshot().decided?.how, 'notSaved');
  assert.deepEqual({ who: pic.snapshot().ended?.who, kind: pic.snapshot().ended?.kind }, { who: 'picker', kind: 'notSaved' });
  detach();
});

test('a pick refused as stale while the picker is on the screen: the read that follows decides who says it — the picker when it stays, the row when that read takes it away or it is gone by then', async () => {
  for (const [what, vpn, extra, stays] of AFTER) {
    for (const leaves of [false, true]) {
      const { home, pic, snap } = setUp();
      pic.watch();
      home.next('read').resolve(nordRead('tag-nord-0001'));
      await tick();
      let there = true;
      const detach = pic.attach('picker');
      const sent = pic.use({ tag: 'tag-place-01', on: 'tag-nord-0001', place: { serverCountries: 'Israel' } }, 'picker', () => there);
      home.next('use').reject(new ApiError(409, 'vpn_changed'));
      assert.deepEqual(await sent, { kind: 'refused', code: 'vpn_changed' });
      assert.equal(snap().ended, null, `${what}: the picker on the screen says it until the read is in`);
      // Settings left before the read is in: the picker is not there with the picture that follows.
      if (leaves) {
        there = false;
        detach();
        pic.forgetEnded();
      }
      home.next('read').resolve(nordRead('tag-other-device', vpn, extra));
      await tick();
      const why = `${what}${leaves ? ', Settings left before the read' : ''}`;
      if (stays && !leaves) assert.equal(snap().ended, null, `${why}: the picker says it, nothing is kept`);
      else assert.deepEqual({ who: snap().ended?.who, kind: snap().ended?.kind }, { who: 'picker', kind: 'changed' }, `${why}: kept for the row`);
      if (!leaves) detach();
    }
  }
});

test('a form refused as stale and closed before the read that follows is in: kept for the row; a read that fails meanwhile forgets nothing; a new request does', async () => {
  const { clock, home, pic, snap } = setUp();
  pic.watch();
  home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
  await tick();
  let there = true;
  const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form', () => there);
  home.next('use').reject(new ApiError(409, 'vpn_changed'));
  await sent;
  home.next('read').reject(new TypeError('Failed to fetch'));
  await tick();
  assert.equal(snap().readFailed, true);
  there = false;
  await clock.pass(10_000);
  home.next('read').resolve(read(MULLVAD, 'tag-other-device'));
  await tick();
  assert.deepEqual({ who: snap().ended?.who, kind: snap().ended?.kind }, { who: 'form', kind: 'changed' }, 'the form was not there with the picture that followed');
  // The form there with the read that follows: its own, nothing kept.
  pic.forgetEnded();
  const two = pic.use(body('tag-mullvad-2', 'tag-other-device'), 'form', () => true);
  home.next('use').reject(new ApiError(409, 'vpn_changed'));
  await two;
  home.next('read').resolve(read(AIRVPN, 'tag-other-2'));
  await tick();
  assert.equal(snap().ended, null, 'said by the form');
  // A new request forgets a refusal whose read is not in yet.
  there = true;
  const three = pic.use(body('tag-mullvad-3', 'tag-other-2'), 'form', () => there);
  home.next('use').reject(new ApiError(409, 'vpn_changed'));
  await three;
  there = false;
  const four = pic.use(body('tag-mullvad-4', 'tag-other-2'), 'form', () => true);
  home.next('use').resolve(read(MULLVAD, 'tag-mullvad-4'));
  await four;
  pic.read();
  home.next('read').resolve(read(MULLVAD, 'tag-mullvad-4'));
  await tick();
  assert.equal(snap().ended, null, 'the new request\'s own ending only');
});

test('a request refused as stale after its card is gone is kept as "changed" for the row, a first copy and the same request sent again alike; a "taken" never is', async () => {
  // A first copy.
  {
    const { home, pic, snap } = setUp();
    pic.watch();
    home.next('read').resolve(read(AIRVPN, 'tag-airvpn-0'));
    await tick();
    const sent = pic.use(body('tag-mullvad-1', 'tag-airvpn-0'), 'form', () => false);
    home.next('use').reject(new ApiError(409, 'vpn_changed'));
    await sent;
    assert.deepEqual({ who: snap().ended?.who, kind: snap().ended?.kind }, { who: 'form', kind: 'changed' }, 'a first copy');
    assert.equal(endedSays(snap().ended, Date.now() + 3_600_000), true, 'said whenever Settings is opened next');
  }
  // The same request sent again (the first copy's fate not known).
  {
    const { pic, home, snap, b } = await lostRequest();
    const again = pic.use(b, 'form', () => false);
    home.next('use').reject(new ApiError(409, 'vpn_changed'));
    await again;
    assert.deepEqual({ who: snap().ended?.who, kind: snap().ended?.kind }, { who: 'form', kind: 'changed' }, 'the same request again');
    // The read that follows changes nothing of it.
    home.next('read').resolve(read(MULLVAD, 'tag-other-device'));
    await tick();
    assert.equal(snap().ended?.kind, 'changed');
  }
  // An ok with the card gone is kept as an ok; a "taken" decided by a read is never kept (above).
});

test('how a request ended is said under the row: an ok answer only within two minutes of it, a refusal whenever Settings is opened next', () => {
  const at = 1_000_000;
  assert.equal(ENDED_OK_MS, 120_000);
  assert.equal(endedSays(null, at), false);
  for (const ok of [{ who: 'form', kind: 'ok', held: [], at }, { who: 'picker', kind: 'ok', held: ['stop_everything'], at }]) {
    assert.equal(endedSays(ok, at), true, 'at once');
    assert.equal(endedSays(ok, at + 120_000), true, 'two minutes on');
    assert.equal(endedSays(ok, at + 120_001), false, 'past two minutes: "Reconnecting" is no longer true');
    assert.equal(endedSays(ok, at + 3_600_000), false, 'an hour later');
  }
  const refused = { who: 'form', kind: 'refused', code: 'nordvpn_token_invalid', at };
  assert.equal(endedSays(refused, at), true);
  assert.equal(endedSays(refused, at + 3_600_000), true, 'an hour later: still what happened to his change');
});
