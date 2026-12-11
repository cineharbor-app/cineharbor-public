/**
 * Viewing mode ("מצב צפייה"). While somebody watches a film, an episode or a trailer through Plex (on a TV
 * started with "Watch on TV", or any other Plex app, at home or away), downloads and seeding are slowed
 * (viewingslow.ts), Plex's own background work that reads the library is stopped (viewingplex.ts), and
 * CineHarbor's heavy jobs are not started. Everything goes back by itself about two minutes after the
 * viewing ends.
 *
 * This file decides "somebody watches" — the only place that does — and keeps the answer in the store
 * (`viewing.state`), so that a restart in the middle of a film (several a day) carries on from it. Every
 * other part reads that record, never Plex. Times are wall-clock times in the record, not counters in
 * memory: those would be lost at a restart and would not move while the Mac sleeps.
 */
import { selfTestTitle } from '../tv/selftest.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { viewingSettings, type SettingsStore, type ViewingSettings } from '../settings.ts';
import type { QbitClient } from '../engines/qbittorrent.ts';
import type { PlexClient } from '../plex/plex.ts';
import { syncSlowMode, type SlowRecord } from './viewingslow.ts';
import { newPlexWorkMemory, stopPlexWork, type PlexWorkMemory } from './viewingplex.ts';

export type Seen = 'playing' | 'paused' | 'nobody' | 'unknown';
/** `players` is a count, for the log only: no device, TV or person is named anywhere. */
export type Reading = { seen: Seen; players: number };
/** Sessions Plex lists as playing, by `<player id>:<item>`: their last position and since when it has not moved. */
export type Frozen = Record<string, { offset: number; since: number }>;
/** `viewing.state`: written only by the detection round (`decide`). */
export type ViewingState = {
  on: boolean;
  since: number | null;
  /** Last reading that kept the mode on (playing, or paused within 30 minutes of playing). */
  seenAt: number | null;
  /** Last playing reading. */
  playingAt: number | null;
  endedAt: number | null;
  /** First of the `unknown` readings in a row while on. */
  unknownSince: number | null;
  read: { at: number; seen: Seen; players: number } | null;
  frozen: Frozen;
  /**
   * Last reading that saw a video playing or paused, whatever viewing mode is (written also with the mode off):
   * the wait for no viewing (`nobodyWatching`) counts its 30 quiet minutes from it.
   */
  watchedAt?: number | null;
};

export const NO_VIEWING: ViewingState = { on: false, since: null, seenAt: null, playingAt: null, endedAt: null, unknownSince: null, read: null, frozen: {} };

const MIN = 60_000;
/** The end comes this long after the last reading that kept the mode on: "about two minutes". */
export const END_AFTER = 2 * MIN;
/** A pause keeps the mode on this long after the last playing reading (a pause for the phone does not flap the speeds). */
export const PAUSE_KEEPS = 30 * MIN;
/** Plex silent this long since the last sighting: nobody streams from it (it runs on this Mac), the speeds come back. */
export const UNKNOWN_ENDS = 10 * MIN;
/** No end in Core's first 90 s: the TV relays are memory, and the watcher may need its second look to follow a playing TV again. */
export const NO_END_BEFORE_S = 90;
/** A session whose position has not moved this long is read as paused (Plex keeps a stopped player listed a while). */
export const FROZEN_AFTER = 5 * MIN;
/** Jobs are not held once the mode has been on this long: a TV left playing all night must not hold them for ever. */
export const HOLD_CEILING = 6 * 60 * MIN;
const FROZEN_MAX = 20;
/** Plex's own types for a film, an episode, and a trailer or an extra. Music and photos do not count. */
const VIDEO = new Set(['movie', 'episode', 'clip']);
/** CineHarbor's own report to Plex for a TV it follows (`tv/relay.ts`): `cineharbor-tv-<player id>`. */
const OWN_TV = 'cineharbor-tv-';

/** One entry of Plex's session list, as far as it is read here. */
type Session = { type?: string; ratingKey?: string; viewOffset?: number; Player?: { state?: string; machineIdentifier?: string } };
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Plex quit on purpose by CineHarbor (Stop everything, the library switch, a disk disconnected): nobody can watch it. */
export function plexQuitOnPurpose(get: <T>(key: string) => T | null): boolean {
  const quiet = get<{ phase?: string }>('quiet.all')?.phase;
  const mig = get<{ phase?: string; plexStopped?: boolean }>('migrate');
  return quiet === 'stopping' || quiet === 'stopped' || mig?.phase === 'switching' || !!mig?.plexStopped || !!get('disks.disconnected');
}

/** One followed TV, as `tv/relay.ts` `relaysNow` gives it (`ratingKey` and `time`: its last reading, when no jump is under way). */
export type RelayLine = { playerId: string; paused: boolean; pending?: boolean; ratingKey?: string; time?: number };

/**
 * One look: is anybody watching? Reads Plex's sessions (one GET) and the TV relays (memory); never writes to
 * Plex, never names a device or a person. A failed read is `unknown`, never `nobody` (rule 6), unless a
 * followed TV plays: its reading is a fact that came through Plex seconds ago.
 */
export async function readViewing(d: {
  get: <T>(key: string) => T | null;
  plex: { raw: <T>(path: string) => Promise<T> } | null;
  relays: () => RelayLine[];
  /** The stored `frozen` of the last round. */
  frozen: Frozen;
  now: number;
  /**
   * Which viewings are nobody watching although Plex or a relay lists them (tv/remote.ts `removedNow`: a title
   * removed with its files while it played; a TV the controls turned off). Its failure leaves nothing out.
   */
  leaveOut?: (entries: { player: string; ratingKey: string }[]) => Promise<(player: string, ratingKey: string) => boolean>;
}): Promise<Reading & { frozen: Frozen }> {
  // Without asking Plex: a failed read of a Plex that is quit must not keep the mode on for ten minutes.
  if (plexQuitOnPurpose(d.get) || !d.plex) return { seen: 'nobody', players: 0, frozen: d.frozen };
  // The self-test's own plays (tv/selftest.ts, its test film while a run is saved) are nobody watching: no slower
  // downloads, no held jobs for a test.
  const testing = selfTestTitle(d.get, d.now);
  const all = d.relays().filter((r) => testing === null || String(r.ratingKey) !== testing);
  const outOf = async (entries: { player: string; ratingKey: string }[]) => (d.leaveOut && entries.length ? await d.leaveOut(entries).catch(() => () => false) : () => false);
  const relayOut = await outOf(all.filter((r) => r.ratingKey !== undefined).map((r) => ({ player: r.playerId, ratingKey: String(r.ratingKey) })));
  // A TV followed again with no reading yet tells nothing (it may be paused): it counts neither way, but its
  // stale session in Plex (CineHarbor's own last report for it) is still skipped below. One left out (a removed
  // title, a TV turned off) is nobody watching.
  const relays = all.filter((r) => !r.pending && !(r.ratingKey !== undefined && relayOut(r.playerId, String(r.ratingKey))));
  const frozen: Frozen = {};
  /** Same rule for a followed TV and a session Plex lists: a position that has not moved for 5 minutes is a pause. */
  const stillFor5 = (key: string, offset: number) => {
    const was = d.frozen[key];
    // (Never later than now: a clock set back must not keep a ghost "moving" for the size of the jump.)
    const since = was && was.offset === offset ? Math.min(was.since, d.now) : d.now;
    if (Object.keys(frozen).length < FROZEN_MAX) frozen[key] = { offset, since };
    return d.now - since >= FROZEN_AFTER;
  };
  let relayPlays = false;
  let relayPaused = false;
  for (const r of relays) {
    // A TV stuck at one place (its app still says playing or buffering) is read like a stuck Plex session.
    // With no position (no reading yet from a play, or a jump under way) it is taken as it says.
    const stuck = !r.paused && r.ratingKey !== undefined && Number.isFinite(r.time) && stillFor5(`${OWN_TV}${r.playerId}:${r.ratingKey}`, Number(r.time));
    if (r.paused || stuck) relayPaused = true;
    else relayPlays = true;
  }
  const failed = () => ({ seen: (relayPlays ? 'playing' : 'unknown') as Seen, players: relays.length, frozen: { ...d.frozen, ...frozen } });
  let sessions: unknown;
  try {
    sessions = await d.plex.raw<unknown>('/status/sessions');
  } catch {
    return failed();
  }
  // An empty body, a page that is not JSON (http() hands back the text) or a list of another shape has told
  // nothing either: only a real session list may say "nobody".
  const box = isObject(sessions) ? sessions.MediaContainer : undefined;
  if (!isObject(box) || (box.Metadata !== undefined && !Array.isArray(box.Metadata))) return failed();
  const list = (box.Metadata ?? []) as unknown[];
  const followed = new Set(all.map((r) => r.playerId));
  const playerOf = (m: Session) => String(m.Player?.machineIdentifier ?? '').replace(/^cineharbor-tv-/, '');
  const sessionOut = await outOf(
    list
      .filter((x): x is Session => isObject(x) && VIDEO.has((x as Session).type ?? '') && (x as Session).Player?.state !== 'stopped' && (x as Session).ratingKey != null)
      .map((m) => ({ player: playerOf(m), ratingKey: String(m.ratingKey) })),
  );
  let playing = relayPlays;
  let paused = relayPaused;
  let players = relays.length;
  for (const entry of list) {
    if (!isObject(entry)) continue;
    const m = entry as Session;
    const state = m.Player?.state;
    if (!VIDEO.has(m.type ?? '') || state === 'stopped') continue;
    const machine = String(m.Player?.machineIdentifier ?? '');
    // A TV CineHarbor follows is counted once, by its relay (fresher than what Plex lists).
    if (machine.startsWith(OWN_TV) && followed.has(machine.slice(OWN_TV.length))) continue;
    if (m.ratingKey != null && sessionOut(playerOf(m), String(m.ratingKey))) continue;
    if (testing !== null && String(m.ratingKey) === testing) continue;
    players++;
    if (state === 'paused') {
      paused = true;
      continue;
    }
    // No position reported yet counts as position 0: a real play reports one within seconds; a ghost that
    // never does is frozen after 5 minutes like any other. Only a position that is garbage is taken as it says.
    const offset = Number(m.viewOffset ?? 0);
    if (!Number.isFinite(offset)) {
      playing = true;
      continue;
    }
    if (stillFor5(`${machine}:${m.ratingKey ?? ''}`, offset)) paused = true;
    else playing = true;
  }
  return { seen: playing ? 'playing' : paused ? 'paused' : 'nobody', players, frozen };
}

/**
 * The next stored record from the last one and a reading. Pure. It starts at the first playing reading (a
 * false start costs two minutes of slower downloads; a late one, the film's first minutes), never from a
 * pause or a silence alone, and never ends in Core's first 90 seconds — unless no round ran for ten minutes
 * or more, which ends the old viewing whatever comes next.
 */
export function decide(prevStored: ViewingState, reading: Reading & { frozen?: Frozen }, settings: Pick<ViewingSettings, 'enabled'>, uptimeS: number, now: number): ViewingState {
  // A clock set back (NTP, a hand change) leaves stored times in the future: they count as "just now", so the
  // usual two minutes (or thirty for a pause) follow instead of the size of the jump.
  const clamp = (x: number | null | undefined) => (typeof x === 'number' && x > now ? now : (x ?? null));
  const prev: ViewingState = { ...prevStored, since: clamp(prevStored.since), seenAt: clamp(prevStored.seenAt), playingAt: clamp(prevStored.playingAt), endedAt: clamp(prevStored.endedAt), unknownSince: clamp(prevStored.unknownSince) };
  const watched = reading.seen === 'playing' || reading.seen === 'paused' ? now : (clamp(prevStored.watchedAt) ?? null);
  const base: ViewingState = { ...NO_VIEWING, ...prev, read: { at: now, seen: reading.seen, players: reading.players }, frozen: reading.frozen ?? prev.frozen ?? {}, ...(watched !== null ? { watchedAt: watched } : {}) };
  const off = (): ViewingState => ({ ...base, on: false, since: null, endedAt: now, unknownSince: null });
  if (!settings.enabled) return prev.on ? off() : { ...base, on: false, since: null, unknownSince: null };
  const { seen } = reading;
  const start = (): ViewingState => ({ ...base, on: true, since: now, seenAt: now, playingAt: now, endedAt: null, unknownSince: null });
  if (!prev.on) return seen === 'playing' ? start() : base;
  // No round for ten minutes or more (the Mac slept, Core was down): whatever was watched then is over,
  // whatever Core's uptime. A film playing now is a new viewing with its own start (the six-hour hold and
  // the log count from it); anything else ends the old one.
  const lastRead = prev.read?.at ?? prev.seenAt ?? prev.since;
  if (lastRead !== null && now - lastRead >= UNKNOWN_ENDS) return seen === 'playing' ? start() : off();
  if (seen === 'playing') return { ...base, seenAt: now, playingAt: now, unknownSince: null };
  const mayEnd = uptimeS >= NO_END_BEFORE_S;
  const seenAgo = now - (prev.seenAt ?? prev.since ?? now);
  if (seen === 'unknown') return mayEnd && seenAgo >= UNKNOWN_ENDS ? off() : { ...base, unknownSince: prev.unknownSince ?? now };
  if (seen === 'paused' && now - (prev.playingAt ?? prev.since ?? now) < PAUSE_KEEPS) return { ...base, seenAt: now, unknownSince: null };
  return mayEnd && seenAgo >= END_AFTER ? off() : { ...base, unknownSince: null };
}

/** Heavy jobs are not started now. From the store only: it answers right after a restart, and never asks Plex. */
export function viewingHold(state: Pick<StateStore, 'get'>, settings: SettingsStore, now = Date.now()): boolean {
  const r = state.get<ViewingState>('viewing.state');
  return viewingSettings(settings).enabled && !!r?.on && now - (r.since ?? now) < HOLD_CEILING;
}

/** A reading older than this says nothing about now (the round runs every 30 s; after a start, its first at 45 s). */
export const NOBODY_FRESH = 2 * MIN;
/** "Nobody watches" also asks that no viewing ended this long ago or less: a film ended, the next one often follows. */
export const NOBODY_QUIET = 30 * MIN;

/**
 * Nobody watches now, and nobody did in the last 30 minutes: the one answer every restart and probe of the disk
 * placement work waits for (docs 6.22). From the stored record only, whatever viewing mode is (the round reads Plex
 * with the mode off too). A reading that failed (`unknown`), a pause, a reading older than two minutes, or no record
 * at all is somebody watching: "could not find out" means "do not".
 */
export function nobodyWatching(state: Pick<StateStore, 'get'>, now = Date.now()): boolean {
  const v = state.get<ViewingState>('viewing.state');
  const r = v?.read;
  if (!v || !r || r.seen !== 'nobody' || now - r.at > NOBODY_FRESH) return false;
  // (A time in the future, after the clock was set back, counts as just now.)
  const last = Math.min(now, Math.max(v.watchedAt ?? 0, v.endedAt ?? 0, v.playingAt ?? 0, v.seenAt ?? 0));
  return now - last >= NOBODY_QUIET;
}

// ---------------------------------------------------------------------------------------------------
// The round: every 30 s (first 45 s after Core starts), one at a time.


export const ROUND_EVERY = 30_000;
/** The TV watcher's first look is at 15 s and a new relay's first reading some seconds later: the first round waits for them. */
export const FIRST_ROUND_AFTER = 45_000;

type ViewingPlex = Pick<PlexClient, 'raw' | 'activities' | 'cancelActivity' | 'stopButlerTask' | 'prefs'>;

export type ViewingDeps = {
  state: Pick<StateStore, 'get' | 'set'>;
  settings: SettingsStore;
  /** A Plex client, or null when Plex is not connected. */
  plex: () => ViewingPlex | null;
  /** The TV relays (tv/relay.ts `relaysNow`). */
  relays: () => RelayLine[];
  /** Viewings that are nobody watching (see `readViewing`). */
  leaveOut?: (entries: { player: string; ratingKey: string }[]) => Promise<(player: string, ratingKey: string) => boolean>;
  qbit: () => Pick<QbitClient, 'preferences' | 'setPreferences' | 'speedLimitsMode' | 'setSpeedLimitsMode'>;
  engines: () => Promise<{ phase: string; enginesUp?: boolean }>;
  log: (m: string) => void;
  /** Step 3 of the round, the jobs that wait for the viewing to end. Called after the record is saved. */
  jobs?: { tick(now: number): void };
  now?: () => number;
  uptimeS?: () => number;
  /** The Mac's local hour (Plex's nightly hours are local). */
  hour?: () => number;
  /** Start the 30-second timer (not in the tests). */
  timers?: boolean;
  plexMemory?: PlexWorkMemory;
};

/** What the Plex step stopped since CineHarbor started (memory), for the system log. */
const plexMemory = newPlexWorkMemory();
export const plexWorkStopped = () => ({ ...plexMemory.stopped });

/**
 * Starts viewing mode's round. Returns `poke` (one more round soon, never two at once: a poke during a round
 * runs one more right after it), and for the tests `run` (a round, awaited) and `settled` (the slow step and
 * the Plex step of the last round finished).
 */
export function startViewing(d: ViewingDeps) {
  const now = d.now ?? Date.now;
  const uptimeS = d.uptimeS ?? (() => process.uptime());
  const mem = d.plexMemory ?? plexMemory;
  const said = new Set<string>();
  const sayOnce = (key: string, m: string) => {
    if (said.has(key)) return;
    said.add(key);
    d.log(m);
  };
  // Each step on its own flight: a hung qBittorrent or Plex never delays the detection or the other step.
  let slow: Promise<unknown> | null = null;
  let plexWork: Promise<unknown> | null = null;

  const round = async () => {
    const prev = d.state.get<ViewingState>('viewing.state') ?? NO_VIEWING;
    const plex = d.plex();
    // A reading that throws is one that told nothing (rule 6): the round still saves it, runs its steps and ticks the list.
    const reading = await readViewing({ get: (k) => d.state.get(k), plex, relays: d.relays, frozen: prev.frozen ?? {}, now: now(), leaveOut: d.leaveOut }).catch((err): Reading & { frozen: Frozen } => {
      sayOnce('read', `Viewing: who is watching could not be read (${err instanceof Error ? err.message : err}) — counted as no answer`);
      return { seen: 'unknown', players: 0, frozen: prev.frozen ?? {} };
    });
    // Read again after the wait (rule 3): Settings may have changed meanwhile. This round is the record's only writer.
    const s = viewingSettings(d.settings);
    const t = now();
    const next = decide(prev, reading, s, uptimeS(), t);
    // Saved before anything acts on it (rule 1).
    d.state.set('viewing.state', next);
    const lastRead = prev.read?.at ?? prev.seenAt ?? prev.since;
    const gapMin = prev.on && lastRead !== null && t - lastRead >= UNKNOWN_ENDS ? Math.round((t - lastRead) / 60_000) : null;
    if (!prev.on && next.on) d.log(`Viewing: someone is watching (${reading.players} player(s)) — viewing mode on`);
    if (prev.on && next.on && gapMin !== null && s.enabled) d.log(`Viewing: no look for ${gapMin} min (the Mac slept or CineHarbor was down) — the last viewing is over, someone is watching now: a new one starts`);
    if (prev.on && !next.on) {
      if (!s.enabled) d.log('Viewing: switched off in Settings — viewing mode off');
      else if (gapMin !== null) d.log(`Viewing: no look for ${gapMin} min (the Mac slept or CineHarbor was down) — the last viewing is over, viewing mode off`);
      else if (reading.seen === 'unknown') d.log('Viewing: Plex has not answered for 10 minutes — viewing mode off');
      else d.log(`Viewing over — viewing mode off (watched ${Math.round((t - (prev.since ?? t)) / 60_000)} min)`);
    }
    if (next.on && next.since !== null && t - next.since >= HOLD_CEILING) sayOnce(`ceiling:${next.since}`, 'Viewing: jobs are no longer held after 6 hours of viewing mode');

    if (!slow) {
      // (Inside a promise: even a qBittorrent client that cannot be made only fails this step.)
      slow = Promise.resolve()
        .then(() => syncSlowMode(d.qbit(), { state: d.state, settings: () => viewingSettings(d.settings), engines: d.engines, uptimeS: uptimeS(), now: t, log: d.log, said }))
        .catch(() => {})
        .finally(() => (slow = null));
    }
    if (!plexWork && next.on && s.enabled && plex && !plexQuitOnPurpose((k) => d.state.get(k))) {
      plexWork = stopPlexWork(plex, t, mem, d.log, next.since ?? t, d.hour?.())
        .catch(() => {})
        .finally(() => (plexWork = null));
    }
    try {
      d.jobs?.tick(t);
    } catch (err) {
      sayOnce('jobs', `Viewing: the jobs waiting for the viewing could not be looked at (${err instanceof Error ? err.message : err})`);
    }
  };

  let running = false;
  let again = false;
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await round().catch((err) => sayOnce('round', `Viewing: a round failed (${err instanceof Error ? err.message : err}) — tried again in 30 s`));
      } while (again);
    } finally {
      running = false;
    }
  };
  const poke = () => void run().catch(() => {});
  if (d.timers !== false) {
    // The 30-second rounds start from the first one, so none runs before the TV relays have had their 45 s.
    setTimeout(() => {
      poke();
      setInterval(poke, ROUND_EVERY).unref();
    }, FIRST_ROUND_AFTER).unref();
  }
  return { poke, run, settled: async () => void (await Promise.all([slow, plexWork])) };
}

// ---------------------------------------------------------------------------------------------------
// The answer of GET /api/viewing: from the store and Settings only (answers while Plex and qBittorrent are silent).

/**
 * One job waiting for the viewing to end, as the screen gets it. `waitsFor`, whatever else holds the list:
 * `'move'` on a cleanup that must wait for a move between disks, `'cleanup'` on a move that must wait for a
 * cleanup from the list (an Organize never carries the field).
 */
export type WaitingLine = { id: string; job: string; at: string; kind?: string; n?: number; to?: string; ids?: number[]; items?: { kind: 'movie' | 'tv'; id: number }[]; waitsFor?: 'move' | 'cleanup' };
/** One job that waited, and what became of it. */
export type DoneLine = { id: string; job: string; at: string; outcome: string; error?: string; summary?: { ok: number; failed: number }; errors?: string[] };
/** What keeps the waiting jobs from starting now (system/viewingjobs.ts), or null: they start within minutes. */
export type WaitingFor = 'viewing' | 'stop_everything' | 'switch' | 'disconnected' | 'move' | null;

export type ViewingStatus = {
  enabled: boolean;
  up: number;
  down: number;
  state: 'off' | 'nobody' | 'watching' | 'unknown' | 'restoring';
  since: string | null;
  seenAt: string | null;
  slowed: boolean;
  upInForce: number | null;
  downInForce: number | null;
  restoring: boolean;
  waitingFor: WaitingFor;
  waiting: WaitingLine[];
  done: DoneLine[];
};

const isoOf = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);

export function viewingStatus(state: Pick<StateStore, 'get'>, settings: SettingsStore, waiting: WaitingLine[], done: DoneLine[], waitingFor: WaitingFor = null): ViewingStatus {
  const s = viewingSettings(settings);
  const v = state.get<ViewingState>('viewing.state') ?? NO_VIEWING;
  const slowRec = state.get<SlowRecord>('viewing.slow');
  const on = !!v.on;
  // Switched off in Settings is said first, also before the round has ended the record and while the speeds
  // are still being put back (then `restoring` says so).
  const st: ViewingStatus['state'] = !s.enabled ? 'off' : on ? (v.read?.seen === 'unknown' ? 'unknown' : 'watching') : slowRec ? 'restoring' : 'nobody';
  return {
    enabled: s.enabled,
    up: s.up,
    down: s.down,
    state: st,
    since: isoOf(v.since),
    seenAt: isoOf(v.seenAt),
    slowed: !!slowRec && on,
    upInForce: slowRec?.wroteUp ?? null,
    downInForce: slowRec?.wroteDl ?? null,
    restoring: !!slowRec && !on,
    waitingFor,
    waiting,
    done,
  };
}
