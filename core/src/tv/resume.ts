/**
 * Continuing a title on an LG TV where it was stopped — as a small state machine.
 *
 * What the TV does (seen in the logs): Plex for LG starts every title at the beginning, whatever start
 * position it is given; it often misses commands sent while it is still loading; and while loading it
 * can report a position it is not really at (the requested one), then play from 0 after all. So nothing
 * is believed from a single report: "playing at X" counts only when the position moves on with the
 * clock (two reports, the position advancing about as much as the time between them).
 *
 * Phases:
 *   starting   → waiting until the TV really plays (position advancing). Already at the saved position
 *                (it honoured it)? done. Else: pause + jump.
 *   jumping    → jump sent; waiting to see it there (retry after 8 s without it, at most 5 jumps).
 *   confirming → reported there: it must stay there for 4 s (not fall back to the beginning).
 *   resuming   → paused by us for the jump: "play" until it really plays (not if the viewer paused).
 *   done       → following only. For 30 s more, falling back to the beginning means: jump again.
 * The viewer's own jump (mini player) ends it all: what they chose wins.
 */

export interface Reading {
  state: string;
  time: number;
  ratingKey: string;
  /** Commands the player accepts right now (when it says). */
  controllable?: string[];
}

export type Phase = 'starting' | 'jumping' | 'confirming' | 'resuming' | 'done';

export interface ResumeState {
  ratingKey: string;
  target: number;
  phase: Phase;
  jumps: number;
  plays: number;
  phaseAt: number;
  startedAt: number;
  pausedByUs: boolean;
  /** Last reading (to see whether the position moves on with the clock). */
  prev?: { time: number; at: number; state: string };
  /** Until when a fall back to the beginning is still caught after done. */
  watchUntil: number;
  /** The viewer: paused (stay paused after the jump); jumped themselves (stop everything). */
  wantPaused?: boolean;
  userJumped?: boolean;
  /** What the TV reported while getting there, for the log. */
  trace: string[];
  /** Since when the TV has been reporting another title (the viewer chose something else there). */
  otherSince?: number;
}

export type Command = 'pause' | 'play' | 'seek';
export interface Step {
  s: ResumeState;
  commands: Command[];
  log?: string;
}

const NEAR = 15_000; // "there": within 15 s before the target
const FELL_BACK = 60_000; // "fell back": more than a minute before the target
const MAX_JUMPS = 5;

export const SHORT_RESUME = 30_000;

export function startResume(ratingKey: string, target: number, now: number): ResumeState {
  return { ratingKey, target, phase: target > SHORT_RESUME ? 'starting' : 'done', jumps: 0, plays: 0, phaseAt: now, startedAt: now, pausedByUs: false, watchUntil: 0, trace: [] };
}

const mmss = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The position moved on with the clock since the last reading: really playing. */
export function advancing(prev: ResumeState['prev'], r: Reading, now: number): boolean {
  if (!prev || r.state !== 'playing' || prev.state !== 'playing') return false;
  const wall = now - prev.at;
  const media = r.time - prev.time;
  return wall >= 700 && media > 0.3 * wall && media < 3 * wall + 2000;
}

/** One reading from the TV → the next state, and what to tell the TV. */
export function resumeStep(s0: ResumeState, r: Reading | null, now: number): Step {
  const s: ResumeState = { ...s0, trace: s0.trace };
  if (s.phase === 'done' && (now >= s.watchUntil || s.userJumped)) return { s, commands: [] };
  if (!r) return { s, commands: [] }; // nothing yet
  if (r.ratingKey !== s.ratingKey) {
    // Another title: for a few seconds it can be the previous one still loading out; after 30 s the
    // viewer chose something else — never "jumping to …" for a title that is not playing.
    if (s.phase === 'done') return { s, commands: [] };
    s.otherSince ??= now;
    if (now - s.otherSince < 30_000) return { s, commands: [] };
    s.phase = 'done';
    s.watchUntil = 0;
    return { s, commands: [], log: `— another title is playing there: automatic jump to ${mmss(s.target)} dropped` };
  }
  s.otherSince = undefined;
  const t = (now - s.startedAt) / 1000;
  if (s.phase !== 'done' && s.trace.length < 40) s.trace.push(`${t.toFixed(0)}s ${r.state}@${mmss(r.time)}`);
  const moving = advancing(s.prev, r, now);
  s.prev = { time: r.time, at: now, state: r.state };
  const there = r.time >= s.target - NEAR;
  const to = (phase: Phase) => {
    s.phase = phase;
    s.phaseAt = now;
  };
  const jump = (why: string): Step => {
    if (s.jumps >= MAX_JUMPS) {
      to('done');
      s.watchUntil = 0;
      return { s, commands: s.pausedByUs && !s.wantPaused ? ['play'] : [], log: `did not stay at ${mmss(s.target)} after ${MAX_JUMPS} jumps (${why}) — trace: ${s.trace.join(', ')}` };
    }
    s.jumps++;
    s.pausedByUs = true;
    to('jumping');
    return { s, commands: ['pause', 'seek'] };
  };
  if (s.userJumped) {
    const was = s.phase;
    to('done');
    // Paused by us for the jump (not by the viewer): play where they jumped to, never left paused.
    const play = s.pausedByUs && !s.wantPaused && r.state !== 'playing';
    return { s, commands: play ? ['play'] : [], log: `— the viewer jumped (while ${was}): automatic jump to ${mmss(s.target)} cancelled — seen: ${s.trace.join(', ')}` };
  }

  switch (s.phase) {
    case 'starting':
      if (moving) {
        if (there) {
          to('done');
          s.watchUntil = now + 30_000;
          return { s, commands: [], log: `started at ${mmss(r.time)} by itself` };
        }
        return jump('started at the beginning');
      }
      // Never seen moving (e.g. it reports nothing useful): after a minute, try anyway.
      if (now - s.phaseAt > 60_000) return jump('no playback seen for a minute');
      return { s, commands: [] };

    case 'jumping':
      if (there) {
        to('confirming');
        return { s, commands: [] };
      }
      if (now - s.phaseAt > 8_000) return jump('the jump did not take');
      return { s, commands: [] };

    case 'confirming':
      if (r.time < s.target - FELL_BACK) return jump(`fell back to ${mmss(r.time)}`);
      // Settled a little before the target (15–60 s, e.g. a keyframe) and staying there, paused by us:
      // after 15 s jump again (or give up after the last jump, playing) — never stuck paused.
      if (!there) return now - s.phaseAt > 15_000 ? jump(`settled at ${mmss(r.time)}, short of ${mmss(s.target)}`) : { s, commands: [] };
      if (now - s.phaseAt >= 4_000) {
        if (s.pausedByUs && !s.wantPaused && r.state !== 'playing') {
          to('resuming');
          s.plays++;
          return { s, commands: ['play'] };
        }
        to('done');
        s.watchUntil = now + 30_000;
        return { s, commands: [], log: `continued at ${mmss(s.target)}${s.jumps > 1 ? ` (jump ${s.jumps})` : ''}` };
      }
      return { s, commands: [] };

    case 'resuming':
      if (r.time < s.target - FELL_BACK) return jump(`fell back to ${mmss(r.time)}`);
      if (s.wantPaused || moving) {
        to('done');
        s.watchUntil = now + 30_000;
        return { s, commands: [], log: `continued at ${mmss(s.target)}${s.jumps > 1 ? ` (jump ${s.jumps})` : ''}` };
      }
      // Paused (it ignored "play"): ask again every 2 s; loading: wait.
      if (r.state === 'paused' && now - s.phaseAt >= 2_000) {
        if (s.plays >= 15) {
          to('done');
          return { s, commands: [], log: `stayed paused at ${mmss(r.time)} (it ignored "play")` };
        }
        s.plays++;
        s.phaseAt = now;
        return { s, commands: ['play'] };
      }
      return { s, commands: [] };

    case 'done':
      // Caught falling back to the beginning shortly after: start over with the jump.
      if (r.time < s.target - FELL_BACK && s.target > SHORT_RESUME) return jump(`fell back to ${mmss(r.time)} after getting there`);
      return { s, commands: [] };
  }
}

/** Still getting there (the mini player shows "jumping to …"; progress is not reported yet). */
export const resuming = (s: ResumeState) => s.phase !== 'done' && !s.userJumped;
