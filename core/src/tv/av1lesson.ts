/**
 * What each TV plays: does it play AV1 as it is, or does the Mac have to convert it? (Nov 15: a 4K film in AV1
 * was converted in software at the film's own speed, and stopped and started.)
 *
 * Learned from reads that are made anyway: Plex's sessions as the TV watcher reads them every 30 s and as the
 * mini player's status reads them, and Plex's list of running conversions as the mini player's status keeps it.
 * Nothing here asks Plex anything, and nothing is ever sent to a player.
 *
 * Stored `tv.av1` (ONE owner: this file): per Plex player that is linked to a TV of the app's list,
 * `{ plays: 'no' | 'yes', at, lastSeenAt, flipsAt }`. No title, no file name and no address: only the player's
 * id, which the TV list already stores.
 * Stored `av1.prefer` `{ on, since }` (same owner): written when the answer of `av1Preferred` changes, for the
 * log, State now and the report. Never read to decide: the preference is worked out from the lessons each time.
 *
 * The proofs (docs/STATE-MACHINES.md, "AV1 on the TVs"):
 * - "no": two reads, 20 s apart or more, of one playing whose video Plex converts from AV1 with no subtitles
 *   drawn into the picture (drawing them converts the picture on any TV) and no reason about a bitrate or a limit.
 * - "yes", the TV's own entry in Plex's sessions: two reads, 60 s apart or more, of an AV1 title played as it is
 *   (or with its video copied).
 * - "yes", a TV that Core follows (its only entry is Core's own, which carries no decision): three reads, each
 *   60 s or more after the one before, of an AV1 title that moved on, while Plex's list of conversions was read
 *   properly and held no conversion at all. A list that was not read is never an empty one.
 * Everything else teaches nothing. A lesson that changed twice in 30 days counts as "not known".
 */
import { BEHIND_OK_MS, conversionOf, readConversion } from './converting.ts';
import type { TvRecord } from './records.ts';

/**
 * `flipsAt`: when the lesson changed, the last five times at most. `unsure`: it changed twice inside 30 days, so it
 * counts as not known until it is proven again (also after those 30 days: what is stored was never proven since).
 */
export type Av1Lesson = { plays: 'no' | 'yes'; at: number; lastSeenAt: number; flipsAt?: number[]; unsure?: true };
type Lessons = Record<string, Av1Lesson>;
type Reader = { get: <T>(key: string) => T | null };
type Store = Reader & { set: (key: string, value: unknown) => void };

const KEY = 'tv.av1';
const PREFER = 'av1.prefer';
const DAY = 86_400_000;
/** A TV that has not played anything for this long no longer counts (it may have left the home). */
export const FORGET_MS = 90 * DAY;
/** A lesson that changed this many times inside `FLIP_WINDOW_MS` is not trusted. */
export const FLIPS_TOO_MANY = 2;
export const FLIP_WINDOW_MS = 30 * DAY;
/** How many times of a change are kept per TV. */
const FLIPS_KEPT = 5;
export const NO_GAP_MS = 20_000;
export const YES_GAP_MS = 60_000;
/** Reads further apart than this are not "in a row": the count starts over. */
const ROW_GAP_MS = 10 * 60_000;
/** A followed TV counts as playing only when its position moved on by this much between two counted reads. */
const MOVED_MS = 10_000;
/** Plex's list of conversions, as the mini player's status last read it, is used for this long. */
const LIST_KEEP_MS = 30_000;

const isAv1Codec = (c: unknown) => typeof c === 'string' && /^av1$/i.test(c.trim());
const lessons = (state: Reader): Lessons => {
  const all = state.get<Lessons>(KEY);
  return all && typeof all === 'object' ? all : {};
};
const tvs = (state: Reader) => (state.get<TvRecord[]>('tvs') ?? []).filter((t) => !!t.playerId);
const flips = (l: Av1Lesson, now: number) => (Array.isArray(l.flipsAt) ? l.flipsAt.filter((t) => now - t < FLIP_WINDOW_MS) : []);

/** What is known about one player: 'no', 'yes', or null (never learned, forgotten, or a lesson that keeps changing). */
export function lessonOf(state: Reader, playerId: string | undefined, now = Date.now()): 'no' | 'yes' | null {
  const l = playerId ? lessons(state)[playerId] : undefined;
  if (!l || (l.plays !== 'no' && l.plays !== 'yes')) return null;
  if (now - (l.lastSeenAt ?? 0) > FORGET_MS) return null;
  if (l.unsure || flips(l, now).length >= FLIPS_TOO_MANY) return null;
  return l.plays;
}

/** Every TV of the list that a Plex player is linked to, with what is known about it. */
export const tvLessons = (state: Reader, now = Date.now()) => tvs(state).map((tv) => ({ tv, plays: lessonOf(state, tv.playerId, now) }));

/**
 * The preference "versions that are not AV1 first": on exactly while at least one TV of the list is known not to
 * play AV1 as it is. A TV that is not known counts for neither side. Worked out at each call from the lessons.
 */
export const av1Preferred = (state: Reader, now = Date.now()) => tvLessons(state, now).some((x) => x.plays === 'no');

/** For State now and the report: the stored lessons as they are (ids only), and the stored `av1.prefer`. */
export const av1Stored = (state: Reader) => ({ lessons: lessons(state), prefer: state.get<{ on?: boolean; since?: number }>(PREFER) });

/** Where this file writes its log lines when a caller has no log of its own (set once, where Core starts). */
let say: (m: string) => void = () => {};
export const av1LogTo = (log: (m: string) => void) => void (say = log);

/**
 * Brings the stored `av1.prefer` in step with the lessons and the TV list as they are now. Called in the very step
 * that saves the TV list (tv/records.ts): a TV that loses or gets its player there changes the preference at once,
 * and State now must never find the stored value behind.
 */
export const av1PreferInStep = (state: Store, now = Date.now()) => syncPrefer(state, now, say);

// ---- memory (lost at a restart: a lesson then needs fresh reads) ----

/** The video formats of an item's versions, as Plex's own details of the item say them (told by the mini player's status). */
const formats = new Map<string, string[]>();
export function noteItemFormats(ratingKey: string, codecs: (string | null | undefined)[]) {
  const list = codecs.filter((c): c is string => typeof c === 'string' && !!c.trim());
  if (!list.length) return;
  formats.set(ratingKey, list);
  if (formats.size > 50) formats.delete(formats.keys().next().value!);
}

/** Plex's list of running conversions as the mini player's status last read it (null: Plex did not answer). */
let kept: { list: unknown[] | null; at: number } | null = null;
export const noteConversions = (list: unknown[] | null, at = Date.now()) => void (kept = { list, at });

/** `lastConv`: how far the conversion had got at the read counted last (a followed TV's "no" only). */
type Run = { ratingKey: string; kind: 'no' | 'yes'; followed: boolean; count: number; lastAt: number; lastPos: number; lastConv: number | null };
const runs = new Map<string, Run>();

/** Forgets everything that is only in memory (for tests, and what a restart does). */
export function forgetAv1Reads() {
  formats.clear();
  runs.clear();
  kept = null;
}

type Entry = {
  ratingKey?: string | number;
  viewOffset?: number;
  duration?: number;
  Player?: { machineIdentifier?: unknown; state?: unknown };
  TranscodeSession?: unknown;
  Media?: { videoCodec?: unknown; Part?: { decision?: unknown }[] }[];
};

/** One read of one player: what it teaches ('no', 'yes'), that a conversion runs ('converting'), or nothing. */
function judge(sessions: unknown, mine: Entry[], playerId: string, running: unknown[] | null): { kind: 'no' | 'yes' | 'converting' | null; followed: boolean; conv?: number | null } {
  const own = mine.filter((e) => e.Player?.machineIdentifier === playerId);
  const followed = own.length === 0;
  const first = own[0] ?? mine[0];
  const key = String(first.ratingKey);
  // The item's formats: Plex's details of the item when the mini player read them, else what the entry lists.
  const listed = (first.Media ?? []).map((m) => m.videoCodec).filter((c): c is string => typeof c === 'string' && !!c.trim());
  const item = formats.get(key) ?? null;
  const allAv1 = (list: string[] | null) => !!list && list.length > 0 && list.every(isAv1Codec);
  const duration = typeof first.duration === 'number' ? first.duration : null;
  // Whose conversion: a TV with its own entry is judged by that entry's own conversion only. Plex's list names no
  // player, and a conversion another device left behind there must never be taken for this TV's (found by the check
  // of Nov 15: the TV said "direct play", one old conversion of the same film was alone in the list, and the TV was
  // learned as not playing AV1). Only a TV Core follows, which has no entry of its own, is judged by the list.
  const c = followed ? conversionOf(sessions, playerId, running, duration) : (own.map((e) => readConversion(e.TranscodeSession, duration)).find(Boolean) ?? null);
  if (c?.video === 'transcode') {
    // What is converted: Plex's own word for the source; when it says none, the item's only format.
    const fromAv1 = c.sourceVideo != null ? isAv1Codec(c.sourceVideo) : allAv1(item);
    const burn = c.subtitles != null && /burn/i.test(c.subtitles);
    const limit = c.reason != null && /bitrate|bandwidth|\blimit(ed|s)?\b/i.test(c.reason);
    // From the list, it must also be a conversion that can be the film that plays: it says how far it got, and that
    // is not more than a little behind where the film is. (That it moves on is asked between the reads.)
    const pos = typeof first.viewOffset === 'number' ? first.viewOffset : 0;
    const within = !followed || (c.convertedTo != null && c.convertedTo >= pos - BEHIND_OK_MS);
    return { kind: fromAv1 && !burn && !limit && within && c.complete !== true ? 'no' : 'converting', followed, conv: c.convertedTo };
  }
  if (!followed) {
    // The TV's own entry: its conversion says the video is copied or played as it is, or there is no conversion
    // and the entry says "direct play". The title is AV1 by the conversion's source, or by every format listed.
    const mineConv = own.map((e) => readConversion(e.TranscodeSession)).find(Boolean) ?? null;
    if (mineConv) {
      const direct = mineConv.video === 'copy' || mineConv.video === 'directplay';
      const av1 = mineConv.sourceVideo != null ? isAv1Codec(mineConv.sourceVideo) : allAv1(item);
      return { kind: direct && av1 ? 'yes' : null, followed };
    }
    const direct = own.some((e) => e.Media?.[0]?.Part?.[0]?.decision === 'directplay');
    return { kind: direct && allAv1(listed) && (item == null || allAv1(item)) ? 'yes' : null, followed };
  }
  // A TV that Core follows: no decision anywhere. Only a list that was really read, and is empty, says "no conversion".
  if (!Array.isArray(running)) return { kind: null, followed };
  if (running.length > 0) return { kind: 'converting', followed };
  return { kind: allAv1(item ?? (listed.length ? listed : null)) ? 'yes' : null, followed };
}

/**
 * One step of the lesson, on a read of Plex's sessions that was made anyway. `running`: Plex's list of running
 * conversions when the caller has it (null: not read); not given, the list the mini player's status last kept is
 * used while it is fresh. A sessions answer that failed or is not a list teaches nothing.
 */
export function learnAv1(state: Store, sessions: unknown, now = Date.now(), log: (m: string) => void = say, running?: unknown[] | null) {
  const list = (sessions as { MediaContainer?: { Metadata?: unknown } } | null | undefined)?.MediaContainer?.Metadata;
  if (!Array.isArray(list)) return;
  const conversions = running !== undefined ? running : kept && now - kept.at < LIST_KEEP_MS ? kept.list : null;
  const linked = new Set(tvs(state).map((t) => t.playerId!));
  const idOf = (e: Entry) => (typeof e?.Player?.machineIdentifier === 'string' ? e.Player.machineIdentifier.replace(/^cineharbor-tv-/, '') : null);
  for (const playerId of new Set((list as Entry[]).map(idOf))) {
    // Only a TV of the app's list: a phone or a browser decides nothing.
    if (!playerId || !linked.has(playerId)) continue;
    const mine = (list as Entry[]).filter((e) => idOf(e) === playerId && e.ratingKey != null);
    if (!mine.length) continue;
    seen(state, playerId, now);
    const first = mine.find((e) => e.Player?.machineIdentifier === playerId) ?? mine[0];
    // Paused or filling up: the film does not move, and a conversion that stands still proves nothing.
    if ((first.Player?.state ?? 'playing') !== 'playing') continue;
    const ratingKey = String(first.ratingKey);
    const pos = typeof first.viewOffset === 'number' ? first.viewOffset : 0;
    const { kind, followed, conv = null } = judge(sessions, mine, playerId, conversions);
    const run = runs.get(playerId);
    if (kind == null) continue;
    if (kind === 'converting') {
      // A conversion runs, though not one that teaches "no": whatever said "plays as it is" no longer stands.
      if (run?.kind === 'yes') runs.delete(playerId);
      continue;
    }
    if (!run || run.ratingKey !== ratingKey || run.kind !== kind || now - run.lastAt > ROW_GAP_MS) {
      runs.set(playerId, { ratingKey, kind, followed, count: 1, lastAt: now, lastPos: pos, lastConv: conv });
      continue;
    }
    // Too soon after the read counted before: not counted, and the wait goes on from that read.
    if (now - run.lastAt < (kind === 'no' ? NO_GAP_MS : YES_GAP_MS)) continue;
    // "Plays as it is" on a followed TV is told from a film that moves; one that stood still starts over.
    if (kind === 'yes' && (followed || run.followed) && pos - run.lastPos < MOVED_MS) {
      runs.set(playerId, { ratingKey, kind, followed, count: 1, lastAt: now, lastPos: pos, lastConv: conv });
      continue;
    }
    // "Does not play it" on a followed TV is told from a conversion in Plex's list: it must have moved on since the
    // read before. One that stands still is somebody's leftover, and the count starts over.
    if (kind === 'no' && (followed || run.followed) && !(conv != null && run.lastConv != null && conv > run.lastConv)) {
      runs.set(playerId, { ratingKey, kind, followed, count: 1, lastAt: now, lastPos: pos, lastConv: conv });
      continue;
    }
    const next: Run = { ratingKey, kind, followed: run.followed || followed, count: run.count + 1, lastAt: now, lastPos: pos, lastConv: conv };
    if (next.count < (kind === 'yes' && next.followed ? 3 : 2)) {
      runs.set(playerId, next);
      continue;
    }
    runs.delete(playerId);
    learned(state, playerId, kind, now, log);
  }
}

/** The player plays something: noted once a day at most, and only for a player that has a lesson. */
function seen(state: Store, playerId: string, now: number) {
  const all = lessons(state);
  const l = all[playerId];
  if (!l || now - (l.lastSeenAt ?? 0) < DAY) return;
  state.set(KEY, { ...all, [playerId]: { ...l, lastSeenAt: now } });
}

function learned(state: Store, playerId: string, plays: 'no' | 'yes', now: number, log: (m: string) => void) {
  const all = lessons(state);
  const old = all[playerId];
  if (old?.plays === plays) {
    // Proven again. A lesson that had kept changing counts once more, when its changes are no longer two in 30 days.
    if (!old.unsure || flips(old, now).length >= FLIPS_TOO_MANY) return;
    state.set(KEY, { ...all, [playerId]: { plays, at: now, lastSeenAt: now, flipsAt: (old.flipsAt ?? []).slice(-FLIPS_KEPT) } });
    log('AV1 on the TVs: what was learned about a TV that had kept changing was proven again, and counts once more');
    syncPrefer(state, now, log);
    return;
  }
  const changed = old && (old.plays === 'no' || old.plays === 'yes');
  const flipsAt = changed ? [...(Array.isArray(old.flipsAt) ? old.flipsAt : []), now].slice(-FLIPS_KEPT) : [];
  const unsure = flipsAt.filter((t) => now - t < FLIP_WINDOW_MS).length >= FLIPS_TOO_MANY;
  state.set(KEY, { ...all, [playerId]: { plays, at: now, lastSeenAt: now, flipsAt, ...(unsure ? { unsure: true as const } : {}) } });
  // No name and no title in the log: which TV it is can be read in Settings.
  log(`AV1 on the TVs: a TV ${plays === 'no' ? 'does not play AV1 as it is (the Mac converts it)' : 'plays AV1 as it is'}${changed ? ` — this replaces what was learned before (changed ${flipsAt.filter((t) => now - t < FLIP_WINDOW_MS).length} time(s) in 30 days${unsure ? ': it counts as not known until it is proven again' : ''})` : ''}`);
  syncPrefer(state, now, log);
}

function syncPrefer(state: Store, now: number, log: (m: string) => void) {
  const on = av1Preferred(state, now);
  const p = state.get<{ on?: boolean }>(PREFER);
  if (p && p.on === on) return;
  state.set(PREFER, { on, since: now });
  if (on) log('AV1 on the TVs: new downloads now prefer versions that are not AV1: a TV here does not play it as it is');
  else if (p) log('AV1 on the TVs: no TV is known not to play AV1 any more: new downloads have no preference about it');
}

/**
 * Housekeeping, from a round that asks Plex nothing (the count of AV1 downloads, every 5 minutes): a TV that has
 * not played anything for 90 days is forgotten, and `av1.prefer` is brought in step with the lessons (a lesson can
 * stop counting by time alone).
 */
export function keepAv1(state: Store, now = Date.now(), log: (m: string) => void = () => {}) {
  const all = lessons(state);
  const old = Object.keys(all).filter((id) => now - (all[id]?.lastSeenAt ?? 0) > FORGET_MS);
  if (old.length) {
    state.set(KEY, Object.fromEntries(Object.entries(all).filter(([id]) => !old.includes(id))));
    log(`AV1 on the TVs: forgot what was learned about ${old.length} TV(s) that played nothing for 90 days`);
  }
  syncPrefer(state, now, log);
}
