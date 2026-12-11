// What each TV plays: does it play AV1 as it is? Learned only from reads of Plex that are made anyway (the
// sessions, and the list of running conversions the mini player's status keeps). Every name here is made up.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { av1Preferred, av1Stored, forgetAv1Reads, keepAv1, learnAv1, lessonOf, noteConversions, noteItemFormats, tvLessons, FORGET_MS } from '../src/tv/av1lesson.ts';
import { watchRound } from '../src/tv/watcher.ts';
import { linkPlayer, tvViews } from '../src/tv/records.ts';
import { stateNow } from '../src/system/statenow.ts';
import { forgetHolds } from '../src/tv/playerpoll.ts';

const HOME = [10, 0, 0, 23].join('.');
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 15, 20, 0, 0);
const memState = (tvs: unknown[] = [{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }, { id: 'tv2', ip: HOME, name: 'Study TV', playerId: 'P2' }]) => {
  const m = new Map<string, unknown>([['tvs', tvs]]);
  return { m, get: <T>(k: string) => (m.get(k) ?? null) as T | null, set: (k: string, v: unknown) => void m.set(k, v) };
};
/** One entry of Plex's sessions. `own`: the TV's own entry; else the entry Core's progress reports make. */
const entry = (o: { player?: string; own?: boolean; key?: string; pos?: number; state?: string; codec?: string | string[]; decision?: string; conv?: Record<string, unknown> }) => ({
  ratingKey: o.key ?? 'itemKeyX',
  viewOffset: o.pos ?? 600_000,
  duration: 7_200_000,
  Player: { machineIdentifier: `${o.own ? '' : 'cineharbor-tv-'}${o.player ?? 'P1'}`, state: o.state ?? 'playing' },
  Media: ([] as string[]).concat(o.codec ?? 'av1').map((c) => ({ videoCodec: c, Part: [{ decision: o.decision }] })),
  ...(o.conv ? { TranscodeSession: o.conv } : {}),
});
const sessions = (...list: unknown[]) => ({ MediaContainer: { Metadata: list } });
const converting = (more: Record<string, unknown> = {}) => ({ videoDecision: 'transcode', audioDecision: 'copy', sourceVideoCodec: 'av1', videoCodec: 'h264', ...more });
const logOf = () => {
  const lines: string[] = [];
  return { lines, log: (m: string) => void lines.push(m) };
};

beforeEach(() => forgetAv1Reads());

test('a TV that converts an AV1 film, with no subtitles burned in, is learned as not playing AV1 after two reads', () => {
  const state = memState();
  const s = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  learnAv1(state, s, T0);
  assert.equal(lessonOf(state, 'P1', T0), null);
  // Too soon after the first read: not counted.
  learnAv1(state, s, T0 + 10_000);
  assert.equal(lessonOf(state, 'P1', T0 + 10_000), null);
  learnAv1(state, s, T0 + 20_000);
  assert.equal(lessonOf(state, 'P1', T0 + 20_000), 'no');
  assert.equal(lessonOf(state, 'P2', T0 + 20_000), null);
});

test('one read teaches nothing', () => {
  const state = memState();
  learnAv1(state, sessions(entry({ own: true, codec: 'h264', conv: converting() })), T0);
  learnAv1(state, sessions(entry({ own: true, decision: 'directplay' })), T0 + DAY);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('a conversion with subtitles burned into the picture teaches nothing about AV1', () => {
  const state = memState();
  const s = sessions(entry({ own: true, codec: 'h264', conv: converting({ subtitleDecision: 'burn' }) }));
  for (const t of [0, 30_000, 60_000, 90_000]) learnAv1(state, s, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('a conversion Plex explains by a bitrate or a limit teaches nothing about AV1', () => {
  const state = memState();
  const s = sessions(entry({ own: true, codec: 'h264', conv: converting({ transcodeReason: 'the bitrate is over the limit set for this player' }) }));
  for (const t of [0, 30_000, 60_000]) learnAv1(state, s, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('a film that is not AV1 teaches nothing, and Plex is asked nothing more for it', async () => {
  const state = memState();
  const s = sessions(entry({ own: true, codec: 'h264', decision: 'directplay' }), entry({ player: 'P2', own: true, codec: 'h264', conv: converting({ sourceVideoCodec: 'hevc' }) }));
  for (const t of [0, 70_000, 140_000, 210_000]) learnAv1(state, s, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
  // The watcher's round, with the lesson in it, asks Plex exactly what it asked before: the players, the sessions,
  // and each player nobody follows. Nothing about the item, nothing about conversions.
  forgetHolds();
  const asked: string[] = [];
  const plex = {
    players: async () => (asked.push('players'), [{ id: 'P1', name: 'Den TV', product: 'Plex for LG' }]),
    raw: async (p: string) => (asked.push(p), sessions(entry({ own: true, conv: converting() }))),
    playerTimeline: async (id: string) => (asked.push(`timeline ${id}`), null),
  };
  await watchRound(plex as never, memState([{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }]) as never, () => {}, () => T0);
  assert.deepEqual(asked, ['players', '/status/sessions', 'timeline P1']);
});

test('the watcher\'s own read of the sessions teaches the lesson', async () => {
  forgetHolds();
  const state = memState([{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }]);
  const plex = {
    players: async () => [{ id: 'P1', name: 'Den TV', product: 'Plex for LG' }],
    raw: async () => sessions(entry({ own: true, codec: 'h264', conv: converting() })),
    playerTimeline: async () => null,
  };
  for (const t of [0, 30_000]) await watchRound(plex as never, state as never, () => {}, () => T0 + t);
  assert.equal(lessonOf(state, 'P1', T0 + 30_000), 'no');
});

test('an item with one AV1 version and one other version teaches nothing', () => {
  const state = memState();
  // The TV's own entry, played as it is; Plex's details of the item (the mini player read them) list two formats.
  noteItemFormats('itemKeyX', ['av1', 'hevc']);
  const own = sessions(entry({ own: true, decision: 'directplay' }));
  for (const t of [0, 70_000, 140_000]) learnAv1(state, own, T0 + t);
  // A followed TV, and an empty list of conversions.
  for (const [i, t] of [0, 70_000, 140_000, 210_000].entries()) learnAv1(state, sessions(entry({ player: 'P2', codec: ['av1', 'hevc'], pos: 600_000 + i * 70_000 })), T0 + t, () => {}, []);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('a TV that plays an AV1 film as it is, by its own entry, is learned as playing it', () => {
  const state = memState();
  const s = sessions(entry({ own: true, decision: 'directplay' }));
  learnAv1(state, s, T0);
  learnAv1(state, s, T0 + 30_000);
  assert.equal(lessonOf(state, 'P1', T0 + 30_000), null);
  learnAv1(state, s, T0 + 60_000);
  assert.equal(lessonOf(state, 'P1', T0 + 60_000), 'yes');
  // And one whose video Plex copies as it is (only the sound is converted).
  const copy = sessions(entry({ player: 'P2', own: true, codec: 'h264', conv: { videoDecision: 'copy', audioDecision: 'transcode', sourceVideoCodec: 'av1' } }));
  learnAv1(state, copy, T0);
  learnAv1(state, copy, T0 + 60_000);
  assert.equal(lessonOf(state, 'P2', T0 + 60_000), 'yes');
});

test('a followed TV counts as playing AV1 only when Plex\'s list of conversions was read, is empty, and the film moved on', () => {
  const at = (i: number) => sessions(entry({ pos: 600_000 + i * 60_000 }));
  // Three reads, a minute apart, the film moving, the list read and empty: learned at the third, not before.
  const state = memState();
  learnAv1(state, at(0), T0, () => {}, []);
  learnAv1(state, at(1), T0 + 60_000, () => {}, []);
  assert.equal(lessonOf(state, 'P1', T0 + 60_000), null);
  learnAv1(state, at(2), T0 + 120_000, () => {}, []);
  assert.equal(lessonOf(state, 'P1', T0 + 120_000), 'yes');

  // The film does not move (the position Core passes on stands still): nothing, however many reads.
  forgetAv1Reads();
  const still = memState();
  for (const t of [0, 60_000, 120_000, 180_000, 240_000]) learnAv1(still, at(0), T0 + t, () => {}, []);
  assert.equal(still.m.get('tv.av1'), undefined);

  // A conversion in the list, even one that cannot be tied to this TV: the count starts over.
  forgetAv1Reads();
  const busy = memState();
  learnAv1(busy, at(0), T0, () => {}, []);
  learnAv1(busy, at(1), T0 + 60_000, () => {}, []);
  learnAv1(busy, sessions(entry({ pos: 720_000 }), entry({ player: 'P9', own: true, codec: 'h264' })), T0 + 120_000, () => {}, [converting({ sourceVideoCodec: 'hevc' })]);
  learnAv1(busy, at(3), T0 + 180_000, () => {}, []);
  learnAv1(busy, at(4), T0 + 240_000, () => {}, []);
  assert.equal(busy.m.get('tv.av1'), undefined);
  learnAv1(busy, at(5), T0 + 300_000, () => {}, []);
  assert.equal(lessonOf(busy, 'P1', T0 + 300_000), 'yes');
});

test('a list of conversions that could not be read is never an empty one', () => {
  const state = memState();
  const at = (i: number) => sessions(entry({ pos: 600_000 + i * 60_000 }));
  // Not read by the caller, and nothing kept from the mini player's status.
  for (const i of [0, 1, 2, 3]) learnAv1(state, at(i), T0 + i * 60_000);
  // The mini player's status asked and Plex did not answer.
  for (const i of [4, 5, 6, 7]) {
    noteConversions(null, T0 + i * 60_000);
    learnAv1(state, at(i), T0 + i * 60_000);
  }
  // A kept list that is older than half a minute.
  noteConversions([], T0 + 8 * 60_000 - 31_000);
  for (const i of [8, 9, 10, 11]) learnAv1(state, at(i), T0 + i * 60_000);
  assert.equal(state.m.get('tv.av1'), undefined);
  // The same reads with a list the mini player's status read a moment before each: learned.
  for (const i of [12, 13, 14]) {
    noteConversions([], T0 + i * 60_000 - 5_000);
    learnAv1(state, at(i), T0 + i * 60_000);
  }
  assert.equal(lessonOf(state, 'P1', T0 + 14 * 60_000), 'yes');
});

test('a paused film, a sessions answer that failed, and a player that is no TV of the list teach nothing', () => {
  const state = memState();
  const paused = sessions(entry({ own: true, codec: 'h264', state: 'paused', conv: converting() }));
  for (const t of [0, 30_000, 60_000]) learnAv1(state, paused, T0 + t);
  for (const t of [0, 30_000, 60_000]) learnAv1(state, null, T0 + t);
  for (const t of [0, 30_000, 60_000]) learnAv1(state, { MediaContainer: {} }, T0 + t);
  const phone = sessions(entry({ player: 'PHONE', own: true, codec: 'h264', conv: converting() }));
  for (const t of [0, 30_000, 60_000]) learnAv1(state, phone, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('a conversion of the sound only never teaches that a TV does not play AV1', () => {
  const state = memState();
  // The TV's own entry: the video is copied, only the sound is converted. That is the proof of "plays AV1 as it is".
  const own = sessions(entry({ own: true, codec: 'h264', conv: { videoDecision: 'copy', audioDecision: 'transcode', sourceVideoCodec: 'av1' } }));
  for (const t of [0, 20_000, 40_000]) learnAv1(state, own, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
  learnAv1(state, own, T0 + 60_000);
  assert.equal(lessonOf(state, 'P1', T0 + 60_000), 'yes');
  // A followed TV: the list holds a sound-only conversion. Nothing is learned either way.
  for (const i of [0, 1, 2, 3]) learnAv1(state, sessions(entry({ player: 'P2', pos: 600_000 + i * 60_000 })), T0 + i * 60_000, () => {}, [{ videoDecision: 'copy', audioDecision: 'transcode', sourceVideoCodec: 'av1' }]);
  assert.equal(lessonOf(state, 'P2', T0 + 180_000), null);
});

test('a newer proven lesson replaces the older one, and the change is counted', () => {
  const state = memState();
  const { lines, log } = logOf();
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  const yes = sessions(entry({ own: true, decision: 'directplay' }));
  learnAv1(state, no, T0, log);
  learnAv1(state, no, T0 + 20_000, log);
  assert.equal(lessonOf(state, 'P1', T0 + 20_000), 'no');
  // One read the other way changes nothing.
  learnAv1(state, yes, T0 + DAY, log);
  assert.equal(lessonOf(state, 'P1', T0 + DAY), 'no');
  learnAv1(state, yes, T0 + DAY + 60_000, log);
  assert.equal(lessonOf(state, 'P1', T0 + DAY + 60_000), 'yes');
  assert.equal(av1Stored(state).lessons.P1.flipsAt?.length, 1);
  assert.ok(lines.some((l) => /replaces what was learned before/.test(l)));
  // A second change inside 30 days: the lesson keeps changing, so it counts as not known.
  learnAv1(state, no, T0 + 2 * DAY, log);
  learnAv1(state, no, T0 + 2 * DAY + 20_000, log);
  assert.equal(av1Stored(state).lessons.P1.plays, 'no');
  assert.equal(lessonOf(state, 'P1', T0 + 2 * DAY + 20_000), null);
  assert.equal(av1Preferred(state, T0 + 2 * DAY + 20_000), false);
  // 30 days after the first change only one is left in the window. What is stored was never proven again: it
  // still counts as not known, and decides nothing.
  const later = T0 + DAY + 60_000 + 30 * DAY + 1;
  assert.equal(lessonOf(state, 'P1', later), null);
  assert.equal(av1Preferred(state, later), false);
  // One read is no proof; two are: the lesson counts again.
  learnAv1(state, no, later, log);
  assert.equal(lessonOf(state, 'P1', later), null);
  learnAv1(state, no, later + 20_000, log);
  assert.equal(lessonOf(state, 'P1', later + 20_000), 'no');
  assert.equal(av1Preferred(state, later + 20_000), true);
});

test('what is stored about a TV keeps the times of its last five changes at most', () => {
  const state = memState();
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  const yes = sessions(entry({ own: true, decision: 'directplay' }));
  let t = T0;
  for (let i = 0; i < 40; i++) {
    const s = i % 2 ? yes : no;
    learnAv1(state, s, t);
    learnAv1(state, s, (t += 61_000));
    t += 61_000;
  }
  assert.equal(av1Stored(state).lessons.P1.flipsAt?.length, 5);
  assert.equal(lessonOf(state, 'P1', t), null);
});

test("a conversion that is alone in Plex's list teaches nothing about a TV whose own entry says it plays the film as it is", () => {
  // Another device had started the same film and left: its conversion is still in the list (same length, made for
  // playing, not ended), and the TV is the only player in the sessions.
  const state = memState();
  const left = [{ ...converting(), context: 'streaming', duration: 7_200_000, maxOffsetAvailable: 900 }];
  const own = sessions(entry({ own: true, decision: 'directplay' }));
  learnAv1(state, own, T0, () => {}, left);
  learnAv1(state, own, T0 + 20_000, () => {}, left);
  learnAv1(state, own, T0 + 40_000, () => {}, left);
  assert.equal(state.m.get('tv.av1'), undefined);
  // The TV's own entry goes on to prove what it says.
  learnAv1(state, own, T0 + 60_000, () => {}, left);
  assert.equal(lessonOf(state, 'P1', T0 + 60_000), 'yes');
  assert.equal(av1Stored(state).lessons.P1.flipsAt?.length, 0);
});

test('a TV that Core follows is learned as not playing AV1 only from a conversion that moves on between the reads and lies within the film', () => {
  // The position Core passes on: 600 s into the film, a second a second. The list holds one conversion.
  const at = (ms: number) => sessions(entry({ pos: 600_000 + ms }));
  const conv = (upTo: number | null, more: Record<string, unknown> = {}) => [{ ...converting(), context: 'streaming', duration: 7_200_000, ...(upTo == null ? {} : { maxOffsetAvailable: upTo }), ...more }];
  const reads = (list: (ms: number) => unknown[]) => {
    forgetAv1Reads();
    const state = memState();
    for (const ms of [0, 20_000, 40_000, 60_000]) learnAv1(state, at(ms), T0 + ms, () => {}, list(ms));
    return lessonOf(state, 'P1', T0 + 60_000);
  };
  // A conversion left behind by a phone that went away: it stands still.
  assert.equal(reads(() => conv(700)), null);
  // One that says no figure of how far it got: it cannot be told whether it moves.
  assert.equal(reads(() => conv(null)), null);
  // One that moves, but far behind where the film is (it is not this film's).
  assert.equal(reads((ms) => conv(300 + ms / 1000)), null);
  // One that has ended.
  assert.equal(reads((ms) => conv(700 + ms / 1000, { complete: true })), null);
  // The TV's own: ahead of the film and moving on.
  assert.equal(reads((ms) => conv(700 + ms / 1000)), 'no');
});

test('a conversion that has ended teaches nothing', () => {
  const state = memState();
  const ended = sessions(entry({ own: true, codec: 'h264', conv: converting({ complete: true }) }));
  for (const t of [0, 20_000, 40_000, 60_000]) learnAv1(state, ended, T0 + t);
  assert.equal(state.m.get('tv.av1'), undefined);
});

test('the stored preference is brought in step in the very step that saves the TV list: a TV known not to play AV1 that loses its player turns it off at once', () => {
  const now = Date.now();
  const lesson = { plays: 'no', at: now, lastSeenAt: now, flipsAt: [] };
  // Two TVs linked to one player (an old mix-up between same-model TVs): the list forgets the link on both.
  const twins = memState([{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }, { id: 'tv2', ip: HOME, name: 'Study TV', playerId: 'P1' }]);
  twins.set('tv.av1', { P1: lesson });
  twins.set('av1.prefer', { on: true, since: now });
  tvViews(twins as never, []);
  assert.equal(av1Preferred(twins), false);
  assert.equal(av1Stored(twins).prefer?.on, false);
  assert.deepEqual(stateNow({ now: Date.now(), get: twins.get, holds: [], engines: { phase: 'ready' } }).find((l) => l.machine === 'AV1 on the TVs')?.broken, []);
  // The TV's Plex app comes back under a new id: the link moves to it, and the old lesson is of no TV.
  const moved = memState([{ id: 'tv1', ip: HOME, name: 'Den TV', model: 'OLED65C1', playerId: 'P1' }]);
  moved.set('tv.av1', { P1: lesson });
  moved.set('av1.prefer', { on: true, since: now });
  tvViews(moved as never, [{ id: 'P1-NEW', name: 'LG OLED65C1', product: 'Plex for LG' }]);
  assert.equal(av1Stored(moved).prefer?.on, false);
  assert.deepEqual(stateNow({ now: Date.now(), get: moved.get, holds: [], engines: { phase: 'ready' } }).find((l) => l.machine === 'AV1 on the TVs')?.broken, []);
  // And a link that comes back turns it on again in the same step.
  linkPlayer(moved as never, 'tv1', 'P1');
  assert.equal(av1Stored(moved).prefer?.on, true);
});

test('a TV that has not played anything for 90 days no longer counts', () => {
  const state = memState();
  const { lines, log } = logOf();
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  learnAv1(state, no, T0, log);
  learnAv1(state, no, T0 + 20_000, log);
  assert.equal(av1Preferred(state, T0 + 89 * DAY), true);
  // It played something (anything) on day 50: counted from then.
  learnAv1(state, sessions(entry({ own: true, codec: 'h264', decision: 'directplay', key: '77' })), T0 + 50 * DAY, log);
  assert.equal(av1Preferred(state, T0 + 139 * DAY), true);
  const late = T0 + 50 * DAY + FORGET_MS + 1;
  assert.equal(lessonOf(state, 'P1', late), null);
  assert.equal(av1Preferred(state, late), false);
  // The housekeeping removes it and brings the stored switch in step.
  keepAv1(state, late, log);
  assert.deepEqual(av1Stored(state).lessons, {});
  assert.equal(av1Stored(state).prefer?.on, false);
  assert.ok(lines.some((l) => /forgot what was learned about 1 TV/.test(l)));
});

test('nothing stored or logged about a TV names a title, a file, a TV or an address', () => {
  const state = memState();
  const { lines, log } = logOf();
  const s = sessions({ ...entry({ own: true, codec: 'h264', conv: converting() }), title: 'The Lighthouse Keepers', Player: { machineIdentifier: 'P1', state: 'playing', address: HOME, title: 'Den TV' } });
  learnAv1(state, s, T0, log);
  learnAv1(state, s, T0 + 20_000, log);
  const stored = JSON.stringify([state.m.get('tv.av1'), state.m.get('av1.prefer')]) + lines.join('\n');
  assert.ok(lines.length >= 2);
  for (const word of ['Lighthouse', 'Den TV', HOME, 'itemKeyX']) assert.ok(!stored.includes(word), word);
  // The log tells no TV apart: not by its name, and not by its player's id.
  const named = memState([{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'PLAYERID-AAAA-1111' }]);
  const said: string[] = [];
  const mine = sessions(entry({ player: 'PLAYERID-AAAA-1111', own: true, codec: 'h264', conv: converting() }));
  learnAv1(named, mine, T0, (m) => void said.push(m));
  learnAv1(named, mine, T0 + 20_000, (m) => void said.push(m));
  assert.ok(said.length >= 2);
  assert.ok(!/PLAYERID|AAAA|1111/.test(said.join('\n')), said.join(' | '));
  assert.deepEqual(Object.keys(av1Stored(state).lessons), ['P1']);
  assert.deepEqual(Object.keys(av1Stored(state).lessons.P1).sort(), ['at', 'flipsAt', 'lastSeenAt', 'plays']);
});

test('a restart keeps the lessons and forgets the reads in a row', () => {
  const state = memState();
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  const yes = sessions(entry({ player: 'P2', own: true, decision: 'directplay' }));
  learnAv1(state, no, T0);
  learnAv1(state, no, T0 + 20_000);
  learnAv1(state, yes, T0 + 20_000);
  // Core restarts: what is in memory is gone.
  forgetAv1Reads();
  assert.equal(lessonOf(state, 'P1', T0 + 80_000), 'no');
  // The read that would have been the second is now a first one.
  learnAv1(state, yes, T0 + 80_000);
  assert.equal(lessonOf(state, 'P2', T0 + 80_000), null);
  learnAv1(state, yes, T0 + 140_000);
  assert.equal(lessonOf(state, 'P2', T0 + 140_000), 'yes');
});

test('the preference is on while one TV is known not to play AV1, and off when the last one plays it', () => {
  const state = memState();
  const { lines, log } = logOf();
  assert.equal(av1Preferred(state, T0), false);
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  learnAv1(state, no, T0, log);
  learnAv1(state, no, T0 + 20_000, log);
  assert.equal(av1Preferred(state, T0 + 20_000), true);
  assert.deepEqual(av1Stored(state).prefer, { on: true, since: T0 + 20_000 });
  assert.ok(lines.some((l) => /new downloads now prefer versions that are not AV1/.test(l)));
  const yes = sessions(entry({ own: true, decision: 'directplay' }));
  learnAv1(state, yes, T0 + DAY, log);
  learnAv1(state, yes, T0 + DAY + 60_000, log);
  assert.equal(av1Preferred(state, T0 + DAY + 60_000), false);
  assert.deepEqual(av1Stored(state).prefer, { on: false, since: T0 + DAY + 60_000 });
});

test('a TV not known turns the preference neither on nor off', () => {
  const state = memState();
  // Nothing known about any TV: off.
  assert.equal(av1Preferred(state, T0), false);
  assert.deepEqual(tvLessons(state, T0).map((x) => x.plays), [null, null]);
  // One TV plays AV1, the other is not known: off.
  const yes = sessions(entry({ player: 'P2', own: true, decision: 'directplay' }));
  learnAv1(state, yes, T0);
  learnAv1(state, yes, T0 + 60_000);
  assert.equal(av1Preferred(state, T0 + 60_000), false);
  // One TV does not, the other one is not known (its lesson is of a player no TV is linked to any more): on.
  const no = sessions(entry({ own: true, codec: 'h264', conv: converting() }));
  learnAv1(state, no, T0 + 120_000);
  learnAv1(state, no, T0 + 140_000);
  state.set('tvs', [{ id: 'tv1', ip: HOME, name: 'Den TV', playerId: 'P1' }, { id: 'tv2', ip: HOME, name: 'Study TV' }]);
  assert.equal(av1Preferred(state, T0 + 140_000), true);
  // A lesson of a player that no TV of the list is linked to decides nothing.
  state.set('tvs', [{ id: 'tv1', ip: HOME, name: 'Den TV' }, { id: 'tv2', ip: HOME, name: 'Study TV', playerId: 'P2' }]);
  assert.equal(av1Preferred(state, T0 + 140_000), false);
});
