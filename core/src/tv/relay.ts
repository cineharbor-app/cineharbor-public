/**
 * Following a TV while it plays: its position to Plex, bringing it to the saved position (resume.ts), the next episode at the end.
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient } from '../plex/plex.ts';
import { endedNaturally, nextEpisodeKey } from './next.ts';
import { resumeStep, resuming, SHORT_RESUME, startResume, type Command, type ResumeState } from './resume.ts';

/** Running progress relays, per player: what it is playing now (for "playing now" in the app). */
type Relay = {
  stop: boolean;
  ratingKey?: string;
  name?: string;
  at?: number;
  /** Last position the TV reported (for the mini player). */
  tl?: { state: string; time: number; duration: number; ratingKey: string; at: number };
  /** The viewer jumped/stopped with the remote: no more automatic jump to the saved position. */
  user?: boolean;
  /** The viewer paused (true) or played (false) with the remote: the automatic resume follows that. */
  wantPaused?: boolean;
  /** The viewer turned off "next episode by itself" for this playback. */
  noNext?: boolean;
  /** The title it was started for (known before the TV reports anything), and where to keep "auto-next off". */
  title?: string;
  state?: StateStore;
  /** The viewer stopped (or turned the TV off): an ended episode does not lead to the next. */
  stoppedByViewer?: boolean;
  /** Still to jump to the saved position (ms) — the TV starts at the beginning first. */
  resumeTo?: number;
  /** Ask the TV again soon (after a remote command). */
  poke?: () => void;
};
const relays = new Map<string, Relay>();

/** What a followed TV last reported. */
/** Already following this player. */
export const isFollowing = (playerId: string) => relays.has(playerId);
export const relayTimeline = (playerId: string) => relays.get(playerId)?.tl ?? null;
/** The saved position the TV is about to be moved to (null when done). */
export const relayResumeTo = (playerId: string) => relays.get(playerId)?.resumeTo ?? null;
/**
 * The viewer used the remote. A jump or stop replaces the automatic jump to the saved position; a
 * pause/play only decides whether playback continues after that jump (it is not cancelled — pressing
 * pause in the first seconds must not leave the movie at its beginning).
 */
export function userControlled(playerId: string, what: 'seek' | 'pause' | 'play', tl?: Relay['tl']) {
  const r = relays.get(playerId);
  if (!r) return;
  if (what === 'seek') r.user = true;
  else r.wantPaused = what === 'pause';
  if (tl) r.tl = tl;
  r.poke?.();
}
/**
 * "Next episode by itself: off" is also kept in the StateStore, by player, for the title it was said
 * for: it must still hold after a Core restart (several a day) or when the TV is followed again — else
 * the series plays on all night. Forgotten after 12 hours, so an old "off" never touches another evening.
 */
const NO_NEXT = 'tv.noNext';
const NO_NEXT_FOR = 12 * 3_600_000;
type NoNext = Record<string, { ratingKey: string; at: number }>;
const savedNoNext = (state: StateStore | undefined, playerId: string, ratingKey: string | undefined) => {
  const e = state?.get<NoNext>(NO_NEXT)?.[playerId];
  return !!e && !!ratingKey && e.ratingKey === ratingKey && Date.now() - e.at < NO_NEXT_FOR;
};
/** "Next episode by itself" on (default) or off, for what this player plays now. */
export function setAutoNext(playerId: string, on: boolean, state?: StateStore, ratingKey?: string) {
  const r = relays.get(playerId);
  const st = state ?? r?.state;
  const key = ratingKey ?? r?.tl?.ratingKey ?? r?.ratingKey ?? r?.title;
  if (st) {
    // Saved first: a restart right after the tap must not lose it.
    const all: NoNext = { ...(st.get<NoNext>(NO_NEXT) ?? {}) };
    delete all[playerId];
    if (!on && key) all[playerId] = { ratingKey: key, at: Date.now() };
    for (const [id, e] of Object.entries(all)) if (Date.now() - e.at >= NO_NEXT_FOR) delete all[id];
    st.set(NO_NEXT, all);
  }
  if (r) r.noNext = !on;
}
export const autoNextOn = (playerId: string, state?: StateStore, ratingKey?: string) => !relays.get(playerId)?.noNext && !savedNoNext(state, playerId, ratingKey);
/** The viewer stopped it (or turned the TV off): no next episode after it. */
export function stoppedByViewer(playerId: string) {
  const r = relays.get(playerId);
  if (r) r.stoppedByViewer = true;
}
/**
 * The saved position a TV is being brought to is also kept in the StateStore, by player: after a Core
 * restart (several a day), or when the following ended on the way, the watcher carries the jump on —
 * else the TV plays on from the beginning and that early place is saved over the real one in Plex.
 * Only for 10 minutes: an old record never moves a TV later.
 */
const PENDING_RESUME = 'tv.pendingResume';
const PENDING_RESUME_FOR = 10 * 60_000;
type PendingResume = Record<string, { ratingKey: string; target: number; at: number }>;
/** The position this player was still being brought to for this title, if that is recent. */
export function pendingResume(state: StateStore, playerId: string, ratingKey: string): number | null {
  const e = state.get<PendingResume>(PENDING_RESUME)?.[playerId];
  return e && e.ratingKey === ratingKey && Date.now() - e.at < PENDING_RESUME_FOR ? e.target : null;
}
/** Saves (or, with null, forgets) the jump under way on this player. */
export function savePendingResume(state: StateStore, playerId: string, e: { ratingKey: string; target: number } | null) {
  const all: PendingResume = { ...(state.get<PendingResume>(PENDING_RESUME) ?? {}) };
  if (!e && !all[playerId]) return;
  delete all[playerId];
  if (e) all[playerId] = { ...e, at: Date.now() };
  for (const [id, x] of Object.entries(all)) if (Date.now() - x.at >= PENDING_RESUME_FOR) delete all[id];
  state.set(PENDING_RESUME, all);
}

/**
 * TVs the controls turned off (by player, when): from that moment such a TV is not shown as playing, whatever Plex
 * still lists for it (its last session, or CineHarbor's own report for it, stays listed a while). The mark ends at
 * the TV's first reading that something plays, taken a while after the mark (the watcher's or a relay's: the TV
 * answers again), when the TV says it is still on after three tries, or after 12 hours. Memory only: after a
 * restart the mark is gone, and the stale entry goes as Plex lets it go.
 */
const turnedOff = new Map<string, number>();
const TURNED_OFF_FOR = 12 * 3_600_000;
/** A reading this soon after the mark is the TV on its way off, not a TV that plays again. */
const TURNED_OFF_SETTLE = 15_000;
export function markTurnedOff(playerId: string, now = Date.now()) {
  turnedOff.set(playerId, now);
}
/** The TV answered and plays (or says it is still on): it is shown again. */
export function clearTurnedOff(playerId: string, now = Date.now(), force = false) {
  const at = turnedOff.get(playerId);
  if (at !== undefined && (force || now - at >= TURNED_OFF_SETTLE)) turnedOff.delete(playerId);
}
/** Turned off from the controls and not seen playing since. */
export function isTurnedOff(playerId: string, now = Date.now()): boolean {
  const at = turnedOff.get(playerId);
  if (at === undefined) return false;
  if (now - at >= TURNED_OFF_FOR) {
    turnedOff.delete(playerId);
    return false;
  }
  return true;
}
/** The title the relay of this player last read (null: no relay, or no reading yet). */
export const followingKey = (playerId: string) => relays.get(playerId)?.ratingKey ?? null;

/** Look at the TV again now (after a remote command). */
export const pokeRelay = (playerId: string) => relays.get(playerId)?.poke?.();

/**
 * Stops following a player (the play command did not reach it). With `mine`: only that relay — a newer
 * one (another play since) is left alone.
 */
export function stopRelay(playerId: string, mine?: unknown) {
  const r = relays.get(playerId);
  if (!r || (mine && r !== mine)) return;
  r.stop = true;
  r.poke?.();
  relays.delete(playerId);
}

export function nowPlayingOnTvs(): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of relays.values()) if (!r.stop && r.ratingKey && r.name && Date.now() - (r.at ?? 0) < 60_000) out.set(r.ratingKey, r.name);
  return out;
}
/**
 * For viewing mode (system/viewing.ts): each followed TV, and whether it is paused. Reads only. A relay with
 * no reading yet counts as playing when a play made it (it exists from the play on, before Plex lists the
 * TV), and so does one still bringing the TV to its saved place (the pause there is ours, for the jump). One
 * the watcher made for a TV it found (no play, no jump) is `pending` until its first reading: it may be paused.
 * With a reading and no jump under way, also the title and position the TV last reported, so that a TV stuck
 * at one place can be told from one that plays.
 */
export function relaysNow(): { playerId: string; paused: boolean; pending: boolean; ratingKey?: string; time?: number }[] {
  return [...relays.entries()]
    .filter(([, r]) => !r.stop)
    .map(([playerId, r]) => ({
      playerId,
      paused: r.resumeTo === undefined && r.tl?.state === 'paused',
      pending: !r.tl && r.resumeTo === undefined && r.title === undefined,
      ...(r.tl && r.resumeTo === undefined ? { ratingKey: r.tl.ratingKey, time: r.tl.time } : {}),
    }));
}
/**
 * Follows a TV playing something we started (or found playing): passes its position on to Plex
 * (continue, now playing, recently watched, watched at the end), and — when it was sent with a saved
 * position — brings it there (see resume.ts: the TV always starts at the beginning).
 */
export function relayProgress(plex: PlexClient, playerId: string, name: string, log: (m: string) => void = () => {}, everyMs = 5_000, resume?: { ratingKey: string; offset: number }, next?: { state: StateStore; viewId: string }) {
  const prev = relays.get(playerId);
  if (prev) {
    prev.stop = true;
    prev.poke?.(); // ends now, not after its next nap (it must not send anything more)
  }
  let rs: ResumeState | null = resume && resume.offset > SHORT_RESUME ? startResume(resume.ratingKey, resume.offset, Date.now()) : null;
  const me: Relay = { stop: false, name, resumeTo: rs ? rs.target : undefined, title: resume?.ratingKey, state: next?.state };
  relays.set(playerId, me);
  // Saved before the play command goes out (see pendingResume).
  if (rs && resuming(rs) && next) savePendingResume(next.state, playerId, { ratingKey: rs.ratingKey, target: rs.target });
  const session = `cineharbor-tv-${playerId}`;
  const command: Record<Command, () => string> = {
    pause: () => '/player/playback/pause?type=video',
    play: () => '/player/playback/play?type=video',
    seek: () => `/player/playback/seekTo?offset=${Math.floor(rs!.target)}&type=video`,
  };
  void (async () => {
    let last: { ratingKey: string; state: string; time: number; duration: number; since: number; at: number } | null = null;
    let idle = 0;
    /** When the TV first said nothing is playing (after its last reading). */
    let idleAt = 0;
    let errors = 0;
    /** Why the following ended: the TV stopped playing (idle), stopped answering, or we were replaced. */
    let ended: 'idle' | 'errors' | 'replaced' | 'timeout' = 'timeout';
    const until = Date.now() + 8 * 3_600_000;
    const nap = (ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(done, ms);
        function done() {
          clearTimeout(t);
          me.poke = undefined;
          r();
        }
        me.poke = done;
      });
    // A short or restarted play must not overwrite the position saved earlier with "0".
    const saveStop = async (l: NonNullable<typeof last>) => {
      if (l.time < 60_000 && Date.now() - l.since < 120_000) return false;
      await plex.reportTimeline(l.ratingKey, 'stopped', l.time, l.duration, session, name).catch(() => {});
      return true;
    };
    // While bringing it to the saved position (and shortly after): look every second.
    const busy = () => !!rs && (resuming(rs) || Date.now() < rs.watchUntil);
    await nap(busy() ? 700 : Math.min(everyMs, 8000));
    while (!me.stop && Date.now() < until) {
      let why = '';
      const tl = await plex.playerTimeline(playerId).then(
        (x) => x,
        (err) => {
          why = err instanceof Error ? err.message : String(err);
          return undefined;
        },
      );
      // Replaced while asking (a new play on this TV): the answer may be the old title's — send nothing.
      if (me.stop) break;
      if (tl === undefined) {
        // Say why once (Plex's own words), so the next log shows what the TV/Plex answered.
        if (errors === 0) log(`Watch on TV: could not read ${name}'s position: ${why.slice(0, 300)}`);
        // A TV that is still starting the title can be silent for a while.
        if (++errors >= (busy() ? 60 : 6)) {
          ended = 'errors';
          break;
        }
      } else if (tl === null) {
        me.tl = undefined;
        if (!idle) idleAt = Date.now();
        if (++idle >= (busy() ? 60 : 2)) {
          ended = 'idle';
          break;
        }
      } else {
        errors = 0;
        idle = 0;
        me.tl = { ...tl, at: Date.now() };
        if (tl.state !== 'stopped') clearTurnedOff(playerId);
        if (last && last.ratingKey !== tl.ratingKey) await saveStop(last);
        if (me.stop) break;
        if (rs) {
          rs.userJumped = !!me.user;
          rs.wantPaused = me.wantPaused;
          const was = resuming(rs);
          const step = resumeStep(rs, tl, Date.now());
          rs = step.s;
          // Got there, the viewer jumped, or another title plays: nothing left to carry on after a restart.
          if (was && !resuming(rs) && next && pendingResume(next.state, playerId, rs.ratingKey) === rs.target) savePendingResume(next.state, playerId, null);
          // Not waiting for the TV's answers (it rarely sends them): the next readings tell.
          for (const c of step.commands) void plex.playerCommand(playerId, command[c]()).catch(() => {});
          if (step.log) log(`Watch on TV: ${name} ${step.log}`);
          me.resumeTo = resuming(rs) ? rs.target : undefined;
        }
        me.ratingKey = tl.ratingKey;
        me.at = Date.now();
        const prevLast = last as { ratingKey: string; since: number } | null;
        last = { ratingKey: tl.ratingKey, state: tl.state, time: tl.time, duration: tl.duration, since: prevLast?.ratingKey === tl.ratingKey ? prevLast.since : Date.now(), at: Date.now() };
        // Plex learns the position only once it is real: not while still getting to the saved one, and
        // not the first seconds of a restart over a saved position.
        const gettingThere = !!rs && resuming(rs) && rs.ratingKey === tl.ratingKey;
        if (!gettingThere && !(tl.time < 60_000 && Date.now() - last.since < 120_000))
          await plex.reportTimeline(tl.ratingKey, tl.state === 'paused' ? 'paused' : 'playing', tl.time, tl.duration, session, name).catch(() => {});
      }
      await nap(busy() ? 1000 : everyMs);
    }
    if (rs && resuming(rs) && rs.trace.length) log(`Watch on TV: ${name} stopped while getting to ${Math.floor(rs.target / 60_000)} min — seen: ${rs.trace.join(', ')}`);
    // Never saved over the real position with one from before getting there.
    if (last && !(rs && resuming(rs)) && (await saveStop(last))) log(`Watch on TV: ${name} stopped at ${Math.floor(last.time / 60_000)} min — position saved in Plex`);
    if (me.stop) ended = 'replaced';
    if (relays.get(playerId) === me) relays.delete(playerId);
    // An episode played to its end and the TV stopped by itself: the next one, like Plex's "up next" —
    // unless the viewer stopped it (here or with the TV's own remote), turned it off, or said no here.
    const natural = ended === 'idle' && !!last && endedNaturally(last, idleAt);
    if (next && ended === 'idle' && last && !natural && last.duration - last.time < 3 * 60_000)
      log(`Watch on TV: ${name} stopped ${Math.round((last.duration - last.time) / 1000)} s before the end — taken as stopped by the viewer, no next episode`);
    if (next && natural && last && !me.noNext && !savedNoNext(next.state, playerId, last.ratingKey) && !me.stoppedByViewer) {
      const key = await nextEpisodeKey(plex, last.ratingKey).catch(() => null);
      if (key) {
        log(`Watch on TV: ${name} finished the episode — playing the next one`);
        const server = await plex.machineId().catch(() => null);
        if (server) void (await import('./play.ts')).playOnTv(next.state, plex, next.viewId, key, server, log).catch((err) => log(`Watch on TV: next episode on ${name} failed: ${err instanceof Error ? err.message : err}`));
      }
    }
  })().catch((err) => {
    // It reads and writes the saved state now (a full disk can make that throw): an unhandled
    // rejection would stop Core. The TV is just no longer followed; the watcher picks it up again.
    if (relays.get(playerId) === me) relays.delete(playerId);
    log(`Watch on TV: following ${name} stopped: ${err instanceof Error ? err.message : err}`);
  });
  return me;
}

/** Is the player playing this item (checked for up to ~15 s)? */
export async function playingNow(plex: PlexClient, playerId: string, ratingKey: string, tries = 6, gapMs = 2500): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const tl = await plex.playerTimeline(playerId).catch(() => null);
    if (tl && tl.ratingKey === ratingKey) return true;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, gapMs));
  }
  return false;
}

