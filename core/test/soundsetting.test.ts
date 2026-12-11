// English sound by default: the switch in Settings (stored and shown the way the viewing switch is), State now's
// line and the report's section. Made-up values only; the report's section holds no title and no path.
import './nodocker.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { openDb } from '../src/db.ts';
import { setSoundSwitch, soundOn } from '../src/plex/sound.ts';
import { stateNow } from '../src/system/statenow.ts';
import { soundSection } from '../src/system/diagnostics.ts';

test('the switch is on by default, is stored when changed, and is what the sound obeys', async () => {
  const { app } = await buildServer(openDb(':memory:'), { logger: false });
  try {
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/plex/sound' })).json(), { enabled: true, chosen: 0 });
    assert.equal(soundOn(), true);
    const off = await app.inject({ method: 'POST', url: '/api/plex/sound', payload: { enabled: false } });
    assert.deepEqual(off.json(), { enabled: false, chosen: 0 });
    assert.equal(soundOn(), false);
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/settings' })).json().plexSound, { english: false });
    // Not a yes or a no: refused, nothing stored.
    for (const payload of [{}, { enabled: 'yes' }, { english: true }]) {
      const bad = await app.inject({ method: 'POST', url: '/api/plex/sound', payload });
      assert.equal(bad.statusCode, 400);
    }
    assert.equal(soundOn(), false);
    const on = await app.inject({ method: 'POST', url: '/api/plex/sound', payload: { enabled: true } });
    assert.deepEqual(on.json(), { enabled: true, chosen: 0 });
    assert.equal(soundOn(), true);
  } finally {
    await app.close();
  }
});

test('the count of files set to English is what the card shows; turning the switch on asks the pass to look', async () => {
  const Fastify = (await import('fastify')).default;
  const { plexRoutes } = await import('../src/routes/plex.ts');
  const stored = new Map<string, unknown>([['plex.soundChanges', { count: 3, recent: [] }]]);
  let settings: Record<string, unknown> = {};
  let looks = 0;
  const app = Fastify();
  await plexRoutes(app as never, {
    secrets: { get: () => ({}), set: () => {} } as never,
    settings: { get: () => ({ ...settings }), update: (p: Record<string, unknown>) => void (settings = { ...settings, ...p }) } as never,
    stack: {} as never,
    state: { get: (k: string) => stored.get(k) ?? null, set: () => {} } as never,
    soundLook: () => void looks++,
  });
  try {
    assert.deepEqual((await app.inject({ method: 'GET', url: '/api/plex/sound' })).json(), { enabled: true, chosen: 3 });
    await app.inject({ method: 'POST', url: '/api/plex/sound', payload: { enabled: false } });
    assert.equal(looks, 0);
    await app.inject({ method: 'POST', url: '/api/plex/sound', payload: { enabled: true } });
    assert.equal(looks, 1);
  } finally {
    await app.close();
  }
});

const H = 3_600_000;
const NOW = Date.parse('2026-11-13T09:00:00Z');
function line(o: { enabled?: boolean; pass?: unknown; changes?: unknown; phase?: string; holds?: string[]; plex?: boolean }) {
  const st = new Map<string, unknown>([
    ['plex.soundPass', o.pass],
    ['plex.soundChanges', o.changes],
  ]);
  return stateNow({ now: NOW, get: (k) => (st.get(k) as never) ?? null, holds: o.holds ?? [], engines: { phase: o.phase ?? 'ready' }, soundEnabled: o.enabled ?? true, plexConnected: o.plex ?? true }).find((l) => l.machine === 'English sound')!;
}

test('State now: the switch, how many files were set to English and when the last, the pass and its last whole look', () => {
  const idle = line({ pass: { wholeEndedAt: NOW - 2 * H, firstAt: NOW - 50 * H }, changes: { count: 4, recent: [{ at: NOW - H, from: 'fre', kind: 'film' }] } });
  assert.equal(idle.state, 'on, idle');
  assert.match(idle.detail!, /4 file\(s\) set to English, the last at 2026-11-13T08:00:00.000Z; the last whole look ended 2026-11-13T07:00:00.000Z/);
  assert.deepEqual(idle.broken, []);
  const running = line({ pass: { running: { since: NOW - 10 * 60_000, kind: 'new' }, firstAt: NOW - 50 * H } });
  assert.equal(running.state, 'looking at new files');
  assert.equal(running.since, '2026-11-13T08:50:00.000Z');
  assert.equal(line({ enabled: false }).state, 'off');
});

test('State now marks a pass running over 30 minutes, and no whole look ended in three days while on with the engines ready', () => {
  assert.match(line({ pass: { running: { since: NOW - 31 * 60_000, kind: 'whole' } } }).broken![0], /running for 31 minutes/);
  assert.deepEqual(line({ pass: { running: { since: NOW - 29 * 60_000, kind: 'whole' } } }).broken, []);
  const stale = { wholeEndedAt: NOW - 73 * H, firstAt: NOW - 400 * H };
  assert.match(line({ pass: stale }).broken![0], /no look at the whole library ended in 73 hours/);
  // Never ended since the first start of the pass, over three days ago.
  assert.equal(line({ pass: { firstAt: NOW - 80 * H } }).broken!.length, 1);
  // Not marked: off, the engines not ready or held, a look running now, under three days, nothing started yet.
  assert.deepEqual(line({ enabled: false, pass: stale }).broken, []);
  assert.deepEqual(line({ phase: 'starting', pass: stale }).broken, []);
  assert.deepEqual(line({ holds: ['stop_everything'], pass: stale }).broken, []);
  assert.deepEqual(line({ pass: { ...stale, running: { since: NOW - 60_000, kind: 'whole' } } }).broken, []);
  assert.deepEqual(line({ pass: { firstAt: NOW - 71 * H } }).broken, []);
  assert.deepEqual(line({}).broken, []);
});

test('the report says the setting, what the last look found and the last ten changes, with no title and no path', () => {
  const st = new Map<string, unknown>([
    ['plex.soundPass', { wholeEndedAt: NOW - H, wholeTriedAt: NOW - H, last: { kind: 'new', startedAt: NOW - 10 * 60_000, endedAt: NOW - 9 * 60_000, ended: 'failed', candidates: 7, changed: 2, left: 3, notFound: 1, error: 'ENOENT: no such file /Volumes/Made Up Disk/TV/Made-Up Show/Season 01' } }],
    ['plex.soundChanges', { count: 12, recent: Array.from({ length: 10 }, (_, i) => ({ at: NOW - i * H, from: i % 2 ? 'fre' : 'Français', kind: i % 3 ? 'episode' : 'film' })) }],
    ['plex.soundJudged', { p1: 11, p2: 0, p3: 0 }],
    ['plex.soundFiles', { m1: 1, e2: 0 }],
  ]);
  const text = soundSection({ get: (k) => (st.get(k) as never) ?? null }, true, NOW);
  assert.match(text, /^Setting: on$/m);
  assert.match(text, /7 with English and another language, 2 set to English, 3 left alone .*, 0 already judged at a playback, 0 with tracks not read yet, 0 with no selected mark, 1 not found in Plex yet/);
  // A stored error that is not a step and a kind (a record from before) is not printed.
  assert.match(text, /ended: failed — \(not said\)\)/);
  assert.match(text, /2 engine file\(s\); 3 Plex file\(s\), of them 1 set to English and 2 left alone/);
  assert.match(text, /Set to English in all: 12/);
  assert.equal(text.split('\n').filter((l) => /^ {2}2026-.* from (fre|Français), an? (film|episode)$/.test(l)).length, 10);
  assert.doesNotMatch(text, /Made Up|Made-Up|\/Volumes|Season/);
  assert.match(soundSection({ get: () => null }, false, NOW), /Setting: off[\s\S]*The last look: none yet[\s\S]*The last changes:\n {2}none/);
});

test('State now on an install with no Plex connected says so plainly, without !!', () => {
  const l = line({ plex: false, pass: { firstAt: NOW - 400 * H } });
  assert.equal(l.state, 'on, Plex not connected (nothing is looked at)');
  assert.deepEqual(l.broken, []);
  // Off stays off.
  assert.equal(line({ plex: false, enabled: false }).state, 'off');
});

test("the report's section: each count on its own, the files noted not ready, how many versions a changed item had, no Plex said plainly", () => {
  const st = new Map<string, unknown>([
    ['plex.soundPass', { last: { kind: 'whole', startedAt: NOW - 20 * 60_000, endedAt: NOW - 10 * 60_000, ended: 'failed', error: 'the finding in Plex: HTTP 500', candidates: 20, changed: 3, left: 4, already: 2, noTracks: 1, noMark: 5, notFound: 2, unnamed: 1, playing: 1, waiting: 1 } }],
    ['plex.soundChanges', { count: 4, recent: [{ at: NOW - H, from: 'fre', kind: 'film', versions: 2 }, { at: NOW - 2 * H, from: 'ger', kind: 'episode' }] }],
    ['plex.soundNotReady', { m1: { at: NOW - H, why: 'notFound' }, m2: { at: NOW - H, why: 'noMark' }, e3: { at: NOW - H, why: 'noMark' }, e4: { at: NOW - H, why: 'noTracks' } }],
  ]);
  const text = soundSection({ get: (k) => (st.get(k) as never) ?? null }, true, NOW, true);
  assert.match(text, /ended: failed — the finding in Plex: HTTP 500\): 20 with English and another language, 3 set to English, 4 left alone \(nothing to change: English, Hebrew or a language not known is selected, one track only, or no English track to pick\), 2 already judged at a playback, 1 with tracks not read yet, 5 with no selected mark, 2 not found in Plex yet, 1 the engine names no episode for, 1 playing at that moment, 1 not ready in the last day \(looked at again once a day\), 0 held by another version of the item/);
  assert.match(text, /Noted not ready \(looked at again once a day\): 4 — 1 not found in Plex, 1 with tracks not read, 2 with no selected mark/);
  assert.match(text, /from fre, a film \(an item with 2 versions\)$/m);
  assert.match(text, /from ger, an episode$/m);
  assert.match(soundSection({ get: () => null }, true, NOW, false), /^Setting: on \(Plex is not connected: nothing is looked at\)$/m);
});

test('a switch whose setting cannot be read counts as off', () => {
  setSoundSwitch(() => {
    throw new Error('settings unreadable');
  });
  assert.equal(soundOn(), false);
  setSoundSwitch(() => false);
});

// --- the wiring the second checks found unguarded ----------------------------------------------------------------

test('State now, as the running app reads it, gives no mark on an install with no Plex connected', async () => {
  const { readStateNow } = await import('../src/system/statenow.ts');
  const { SettingsStore } = await import('../src/settings.ts');
  const db = openDb(':memory:');
  const stored = new Map<string, unknown>([['plex.soundPass', { firstAt: Date.now() - 5 * 24 * H }]]);
  const read = (secrets: Record<string, string>) =>
    readStateNow({
      state: { get: <T,>(k: string) => (stored.get(k) as T) ?? null },
      stack: { holds: () => [], status: async () => ({ phase: 'ready' }) },
      updater: { status: () => ({ state: 'idle', error: null, latest: null, available: false, channel: 'stable', rolledBack: null }) },
      organizer: { status: () => ({ phase: 'idle' }) },
      settings: new SettingsStore(db),
      secrets: { get: () => secrets },
    } as never);
  const none = (await read({})).find((l) => l.machine === 'English sound')!;
  assert.equal(none.state, 'on, Plex not connected (nothing is looked at)');
  assert.deepEqual(none.broken, []);
  // With a token (made up) the same five days are marked: the line reads the token, not a guess.
  const connected = (await read({ plexToken: 'made-up-token' })).find((l) => l.machine === 'English sound')!;
  assert.equal(connected.state, 'on, idle');
  assert.match(connected.broken!.join(), /no look at the whole library ended in 120 hours/);
  db.close();
});

test('the server gives the pass the TVs CineHarbor follows', async () => {
  const { relayProgress, stopRelay, nowPlayingOnTvs } = await import('../src/tv/relay.ts');
  const { app, soundPass } = await buildServer(openDb(':memory:'), { logger: false });
  // A made-up TV that CineHarbor follows plays item k42.
  const plex = { playerTimeline: async () => ({ state: 'playing', time: 90_000, duration: 5_400_000, ratingKey: 'k42' }), reportTimeline: async () => {} };
  relayProgress(plex as never, 'den-tv', 'Den TV', () => {}, 5);
  try {
    const end = Date.now() + 20_000;
    while (!nowPlayingOnTvs().has('k42') && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.ok(nowPlayingOnTvs().has('k42'));
    const tvs = (soundPass as unknown as { d: { tvsPlaying?: () => Iterable<string> } }).d.tvsPlaying;
    assert.ok(tvs, 'the pass is given the TVs');
    assert.deepEqual([...tvs()], ['k42']);
  } finally {
    stopRelay('den-tv');
    await app.close();
  }
});
