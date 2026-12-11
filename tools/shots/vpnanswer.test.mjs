// What the page takes as home's VPN read (web/src/vpnanswer.ts, docs/STATE-MACHINES.md 13.3 I7): the answer of
// GET /api/vpn/credentials, and the answer of POST /api/vpn/use that the picture writes as its read. Anything else is
// no answer (rule 6). The case it is for: an update rolled back while a page of the newer version is open. The
// released version's read is `{ hasKey, hasNordToken }` and nothing else; taken as a read, the page's copy of the
// choice, the menu's VPN badge, the Settings row and the form would read a provider of nothing and the whole page
// would go blank, the version watcher that reloads it included. Plain: home and the clock are fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vpnAnswer } from '../../web/src/vpnanswer.ts';
import { makeVpnPicture, AGAIN_MS } from '../../web/src/vpnpicture.ts';
import { draftOf } from '../../web/src/vpndraft.ts';

const NORD = { provider: 'nordvpn', serverCountries: 'Switzerland', serverCity: 'Zurich' };
/** Home's VPN read as core/src/vpn/stored.ts vpnRead gives it (never a key). */
const READ = { vpn: NORD, hasKey: true, hasPresharedKey: false, hasNordToken: true, keyFor: 'nordvpn', tag: 'tag-home-0001', held: [] };
/** The released version's GET /api/vpn/credentials (0.9.235, core/src/routes/stack.ts). */
const RELEASED = { hasKey: true, hasNordToken: true };

test("the released version's answer is not a VPN read; home's whole read is, also with nothing stored yet", () => {
  assert.throws(() => vpnAnswer(RELEASED));
  assert.deepEqual(vpnAnswer(READ), READ);
  // An install that never chose a VPN and never wrote a tag or a key's owner, with the engines held.
  const fresh = { vpn: { provider: null }, hasKey: false, hasPresharedKey: false, hasNordToken: false, keyFor: null, tag: null, held: ['stop_everything'] };
  assert.deepEqual(vpnAnswer(fresh), fresh);
  // POST /api/vpn/use answers the read with `ok`.
  const ok = { ok: true, ...READ, vpn: { provider: 'other', otherProvider: 'airvpn' }, keyFor: 'other:airvpn', hasPresharedKey: true };
  assert.deepEqual(vpnAnswer(ok), ok);
});

test('an answer that is nearly the VPN read is not one', () => {
  const { vpn: _vpn, ...noVpn } = READ;
  const { held: _held, ...noHeld } = READ;
  const nearMisses = {
    'no vpn': noVpn,
    'a vpn with no provider': { ...READ, vpn: { serverCountries: 'Switzerland' } },
    'a tag that is a number': { ...READ, tag: 7 },
    'held missing': noHeld,
    'a vpn of null': { ...READ, vpn: null },
    'a provider that is a number': { ...READ, vpn: { provider: 1 } },
    'hasKey missing': { ...READ, hasKey: undefined },
    'hasPresharedKey a string': { ...READ, hasPresharedKey: 'yes' },
    'keyFor a number': { ...READ, keyFor: 1 },
    'held not a list': { ...READ, held: 'stop_everything' },
    'a hold that is not text': { ...READ, held: [1] },
    'nothing at all': null,
    'a list': [READ],
    'text': 'Not Found',
  };
  for (const [name, x] of Object.entries(nearMisses)) assert.throws(() => vpnAnswer(x), undefined, name);
});

/** A clock that runs nothing by itself: the picture's timers are only counted. */
function fakeClock() {
  const timers = [];
  return {
    now: () => 1_000_000,
    setTimeout: (fn, ms) => {
      const t = { ms, fn };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      const i = timers.indexOf(t);
      if (i >= 0) timers.splice(i, 1);
    },
    timers,
  };
}
const tick = () => new Promise((r) => setImmediate(r));

/**
 * The page as it uses the picture: App's copy of the choice follows it (web/src/App.tsx), and the three places that
 * read a provider from it — the menu's VPN badge (Layout), the Settings row (SettingsPage), the form's draft (Setup,
 * only from a picture written by its read) — are read after every write.
 */
function page(io) {
  const clock = fakeClock();
  let kept = null;
  const pic = makeVpnPicture({ ...io, keep: { load: () => kept, save: (v) => (kept = v) }, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  let settings = { setupComplete: true, vpn: NORD };
  const drawn = [];
  // What a screen would draw, or 'throws' where drawing it throws (a render error blanks the whole page).
  const safe = (f) => {
    try {
      return f();
    } catch {
      return 'throws';
    }
  };
  pic.subscribe(() => {
    const p = pic.snapshot().pic;
    if (p) settings = settings.vpn !== p.vpn ? { ...settings, vpn: p.vpn } : settings;
    drawn.push({
      badge: safe(() => settings.vpn.provider),
      row: safe(() => (pic.snapshot().pic?.vpn ?? settings.vpn).provider),
      draft: safe(() => (pic.snapshot().pic ? draftOf(pic.snapshot().pic).vpn.provider : null)),
    });
  });
  return { clock, pic, snap: () => pic.snapshot(), settings: () => settings, drawn };
}

test("a read answered by the released version (an update rolled back) is a failed read: the picture stays as it was, the row can say it could not read, and nothing on the page meets a choice it cannot draw", async () => {
  const p = page({ read: async () => vpnAnswer(RELEASED), use: async () => assert.fail('nothing is sent') });
  p.pic.watch();
  await tick();
  assert.equal(p.snap().pic, null);
  assert.equal(p.snap().readFailed, true);
  assert.equal(p.snap().gen, 0);
  // The page's copy keeps the choice it read from the settings; the badge and the row draw it.
  assert.equal(p.settings().vpn, NORD);
  assert.ok(p.drawn.every((d) => d.badge === 'nordvpn' && d.row === 'nordvpn'));
  // Read again in 10 seconds, as after any failed read while a screen watches (the version watcher reloads the page
  // within 30 seconds meanwhile).
  assert.ok(p.clock.timers.some((t) => t.ms === AGAIN_MS));

  // A picture the newer version wrote before the rollback stays the picture, as after any failed read.
  const answers = [READ, RELEASED];
  const q = page({ read: async () => vpnAnswer(answers.shift()), use: async () => assert.fail('nothing is sent') });
  q.pic.watch();
  await tick();
  assert.equal(q.snap().gen, 1);
  q.pic.read();
  await tick();
  assert.equal(q.snap().pic, READ);
  assert.equal(q.snap().gen, 1);
  assert.equal(q.snap().readFailed, true);
  assert.ok(q.drawn.every((d) => d.badge === 'nordvpn' && d.row === 'nordvpn' && (d.draft === null || d.draft === 'nordvpn')));
});

test('a request answered by something that is not the VPN read is "not known", and the reads decide it', async () => {
  const p = page({ read: async () => vpnAnswer(RELEASED), use: async () => vpnAnswer({ ok: true }) });
  const end = await p.pic.use({ tag: 'tag-page-0001', on: null, vpn: { provider: 'none' } }, 'form');
  assert.deepEqual(end, { kind: 'noAnswer' });
  assert.equal(p.snap().lost?.tag, 'tag-page-0001');
  await tick();
  assert.equal(p.snap().pic, null);
  assert.ok(p.drawn.every((d) => d.badge === 'nordvpn' && d.row === 'nordvpn'));
});
