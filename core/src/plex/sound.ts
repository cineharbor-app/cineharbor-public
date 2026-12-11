/**
 * English sound by default: when a file would start in another language (French, say) and also has an English
 * sound track, CineHarbor selects the English one in Plex. A Hebrew track stays, and so does a choice the owner
 * makes himself. Plex keeps the choice on every device, from the next start of the file.
 *
 * Two moments judge a file (`PlexClient.preferSound`, the rule `chooseEnglishSound` in plex.ts):
 * - right before a playback CineHarbor starts on a TV, and when the "Watch in Plex" link is made, next to the
 *   subtitle pick (`pickTracks`);
 * - the pass in the background, for new files and for the files already in the library (`SoundPass`, below).
 * Each file is judged once (`soundMemory`): whatever track is selected there later is the owner's own.
 */
import type { StateStore } from '../discovery/candidates.ts';
import { mendBeforePlay, type Outcome } from './stalesubs.ts';
import { covers, failureKind, plexItemKey, trackLanguage, type FindOptions, type PlexClient, type SoundResult, type SubtitleMemory } from './plex.ts';

type Store = Pick<StateStore, 'get' | 'set'>;

/** Per Plex part (one file): the sound track CineHarbor selected, or 0 when it looked and left Plex's choice alone. */
export const JUDGED = 'plex.soundJudged';
/** The newest 20,000 parts are kept: a part dropped from it may be judged once more. */
export const JUDGED_MAX = 20_000;
/** How many files were set to English, and the last ten changes (when, from which language, a film or an episode). */
export const CHANGES = 'plex.soundChanges';
/** `versions`: how many versions the item had, when more than one (the write may reach them all: see `preferSound`). */
export type SoundChanges = { count: number; recent: { at: number; from: string; kind: 'film' | 'episode' | null; versions?: number }[] };

/**
 * The parts judged, by part id. Kept as "p<id>" keys: the store keeps them in the order they were written, so
 * the trim drops the oldest (number-like keys would come out in number order).
 */
export function soundMemory(state: Store): SubtitleMemory {
  return {
    get: (partId) => state.get<Record<string, number>>(JUDGED)?.[`p${partId}`] ?? null,
    set: (partId, streamId) => {
      const all = { ...(state.get<Record<string, number>>(JUDGED) ?? {}) };
      delete all[`p${partId}`];
      all[`p${partId}`] = streamId;
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - JUDGED_MAX))) delete all[k];
      state.set(JUDGED, all);
    },
  };
}

/** Counts what was set to English (for State now, the report and the Settings line). Never a title. */
export function noteSoundChanges(state: Store, r: Pick<SoundResult, 'changed' | 'kind'> & Partial<Pick<SoundResult, 'versions'>>, now = Date.now()) {
  if (!r.changed.length) return;
  const c = state.get<SoundChanges>(CHANGES) ?? { count: 0, recent: [] };
  const several = (r.versions ?? 1) > 1 ? { versions: r.versions } : {};
  const recent = [...r.changed.map((x) => ({ at: now, from: x.from, kind: r.kind, ...several })), ...(c.recent ?? [])].slice(0, 10);
  state.set(CHANGES, { count: (c.count ?? 0) + r.changed.length, recent });
}

/**
 * The switch in Settings ("When a file has several sound tracks, choose English"), given by the server at start.
 * Not given (a test of something else, a tool): off, so nothing here asks Plex anything.
 */
let switchOn: () => boolean = () => false;
export function setSoundSwitch(fn: () => boolean) {
  switchOn = fn;
}
export const soundOn = () => {
  try {
    return switchOn();
  } catch {
    return false;
  }
};

/** The languages a change moved away from, for the one log line (no title). */
export const fromWhat = (r: Pick<SoundResult, 'changed'>) => [...new Set(r.changed.map((x) => x.from))].join(', ');

/**
 * Subtitles and sound for one item, right before it is watched. With the switch off: exactly the subtitle pick
 * of before. On: one read of the item for both, then the two writes side by side, so the wait is never longer
 * than the subtitle pick's (its read and its write, each with its 10 s limit). Nothing here can fail the
 * playback or the link: every failure is "nothing chosen". `sound`: the language the file would have started in,
 * when English was selected.
 */
export async function pickTracks(plex: PlexClient, state: Store, ratingKey: string, subs: SubtitleMemory, play: { log?: (m: string) => void; onWait?: () => void; limitMs?: number } = {}): Promise<{ subs: { lang: 'he' | 'en'; embedded: boolean } | null; sound: string | null; mended?: Outcome | null }> {
  // A subtitle choice pointing at a file that is gone fails the play (6 Dec 2026): mended first (30 s at most, the
  // page told at once through `onWait`), so the pick below reads the title as Plex lists it after (plex/stalesubs.ts,
  // docs 8.20). It never fails the play. Played with no subtitle (`played_without`): no pick over that none.
  const mended = await mendBeforePlay(ratingKey, play);
  if (mended === 'played_without') return { subs: null, sound: null, mended };
  return { ...(await pickNow(plex, state, ratingKey, subs)), mended };
}

async function pickNow(plex: PlexClient, state: Store, ratingKey: string, subs: SubtitleMemory): Promise<{ subs: { lang: 'he' | 'en'; embedded: boolean } | null; sound: string | null }> {
  if (!soundOn()) return { subs: await plex.preferSubtitles(ratingKey, subs).catch(() => null), sound: null };
  const item = await plex.readItem(ratingKey).catch(() => undefined);
  // Not read: the subtitle pick would have failed on the same read.
  if (item === undefined) return { subs: null, sound: null };
  const [s, sound] = await Promise.all([
    plex.preferSubtitles(ratingKey, subs, item).catch(() => null),
    plex
      .preferSound(ratingKey, soundMemory(state), item)
      .then((r) => {
        noteSoundChanges(state, r);
        return r.changed.length ? fromWhat(r) : null;
      })
      .catch(() => null),
  ]);
  return { subs: s, sound };
}

// ---------------------------------------------------------------------------------------------------
// The pass: the files the engines say have English and another language, judged in the background.

/** The engine's files judged (film "m<file id>", episode "e<file id>"): 1 set to English, 0 left alone. */
export const FILES = 'plex.soundFiles';
export const FILES_MAX = 20_000;
/** The pass: running (since when, which kind), when the last whole pass ended, and what the last pass found. */
export const PASS = 'plex.soundPass';
export type PassKind = 'new' | 'whole';
export type PassEnd = 'done' | 'cut' | 'failed' | 'held' | 'off' | 'no Plex' | 'restart';
export type PassRecord = {
  running?: { since: number; kind: PassKind } | null;
  /** The last whole pass that went through to its end. */
  wholeEndedAt?: number;
  /** The last whole pass, however it ended (the next try waits an hour after it). */
  wholeTriedAt?: number;
  /** The first start of the pass on this Mac (State now counts its three days from here until a whole pass ends). */
  firstAt?: number;
  last?: { kind: PassKind; startedAt: number; endedAt: number; ended: PassEnd; error?: string } & PassCounts;
};
/**
 * What one pass found, each candidate (an engine's file) counted once: set to English; left alone (nothing to change:
 * English, Hebrew or a language not known is selected, one track only, or no English track made for the film);
 * already judged at a playback or a link; tracks not read yet by Plex; several tracks and none marked selected; not
 * found in Plex yet; the engine named no episode for the file; it played at that moment (left for the next pass);
 * found not ready in the last day (not looked at again yet); and held by another version of the item (its start is
 * Hebrew, not known, or has no mark). A file whose write Plex refused is counted in none: the pass ends on it.
 */
export type PassCounts = { candidates: number; changed: number; left: number; already: number; noTracks: number; noMark: number; notFound: number; unnamed: number; playing: number; waiting: number; held: number };
const noCounts = (): PassCounts => ({ candidates: 0, changed: 0, left: 0, already: 0, noTracks: 0, noMark: 0, notFound: 0, unnamed: 0, playing: 0, waiting: 0, held: 0 });
type Ask = { whole: boolean; folders: Set<string>; again: Set<string> };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const NEW_AFTER = 3 * MIN;
export const FIRST_LOOK = 5 * MIN;
export const LOOK_EVERY = HOUR;
export const PASS_MAX = 20 * MIN;
export const REQUEST_LIMIT = 30_000;
/** At most three files a second, one show every two seconds. */
export const FILE_GAP = 334;
export const SHOW_GAP = 2_000;
/** Candidates of a pass for new files that were not ready are looked at once more this much later. */
export const RETRY_AFTER = 10 * MIN;
/** The candidates found not ready (engine file key: when, and why), next to the memories; the newest 20,000. */
export const NOT_READY = 'plex.soundNotReady';
type NotReady = 'notFound' | 'noTracks' | 'noMark' | 'held';

function notReadyMemory(state: Store) {
  const all = () => state.get<Record<string, { at: number; why: NotReady }>>(NOT_READY) ?? {};
  return {
    get: (key: string) => all()[key] ?? null,
    set: (key: string, why: NotReady, at: number) => {
      const next = { ...all() };
      delete next[key];
      next[key] = { at, why };
      const keys = Object.keys(next);
      for (const k of keys.slice(0, Math.max(0, keys.length - FILES_MAX))) delete next[k];
      state.set(NOT_READY, next);
    },
    drop: (key: string) => {
      const cur = all();
      if (!(key in cur)) return;
      const next = { ...cur };
      delete next[key];
      state.set(NOT_READY, next);
    },
  };
}

/**
 * Worth a look in Plex: the engine's list of a file's sound languages ("eng/fre", "French / English") names two or
 * more, one of them English and one a known language that is neither English nor Hebrew, in any order. Which one
 * Plex has selected is read in Plex; this only says which files can need it.
 */
export function soundCandidate(audioLanguages?: string | null): boolean {
  const langs = String(audioLanguages ?? '')
    .split(/[\s/,;|+&]+/)
    .filter(Boolean)
    .map((l) => trackLanguage({ languageCode: l }));
  return langs.length >= 2 && langs.includes('en') && langs.includes('other');
}

/** The counts of a pass in words, for its log line and the report (old records lack the newer counts: 0). */
export function countsLine(c: Partial<PassCounts>): string {
  const v = (k: keyof PassCounts) => c[k] ?? 0;
  return [
    `${v('candidates')} with English and another language`,
    `${v('changed')} set to English`,
    `${v('left')} left alone (nothing to change: English, Hebrew or a language not known is selected, one track only, or no English track to pick)`,
    `${v('already')} already judged at a playback`,
    `${v('noTracks')} with tracks not read yet`,
    `${v('noMark')} with no selected mark`,
    `${v('notFound')} not found in Plex yet`,
    `${v('unnamed')} the engine names no episode for`,
    `${v('playing')} playing at that moment`,
    `${v('waiting')} not ready in the last day (looked at again once a day)`,
    `${v('held')} held by another version of the item (looked at again once a day)`,
  ].join(', ');
}

function filesMemory(state: Store) {
  return {
    has: (key: string) => state.get<Record<string, number>>(FILES)?.[key] != null,
    set: (key: string, v: number) => {
      const all = { ...(state.get<Record<string, number>>(FILES) ?? {}) };
      delete all[key];
      all[key] = v;
      const keys = Object.keys(all);
      for (const k of keys.slice(0, Math.max(0, keys.length - FILES_MAX))) delete all[k];
      state.set(FILES, all);
    },
  };
}

type Engine = { get<T>(path: string, timeoutMs?: number): Promise<T> };

/** The steps a pass can fail at, as its record and its log line name them. */
type Step = "the films' list" | "the shows' list" | "a show's files" | 'the finding in Plex' | 'what plays now' | 'the read of the item' | 'the write of the choice' | 'the record';
/** A failure the pass itself names: the step and its kind, nothing else. */
class StepFailed extends Error {
  constructor(step: Step, kind: string) {
    super(`${step}: ${kind}`);
  }
}

/**
 * CineHarbor's own store, as the judging of a file uses it: a read or a write that fails there is the record's
 * failure ("the record: not saved"), never Plex's, whichever step was asking Plex at that moment.
 */
function recordStore(s: Store): Store {
  const sure = <T,>(fn: () => T): T => {
    try {
      return fn();
    } catch {
      throw new StepFailed('the record', 'not saved');
    }
  };
  return { get: <T,>(k: string) => sure(() => s.get<T>(k)), set: (k: string, v: unknown) => sure(() => s.set(k, v)) } as Store;
}
type Movie = { title?: string; year?: number; imdbId?: string; tmdbId?: number; movieFile?: { id: number; mediaInfo?: { audioLanguages?: string } } };
type Series = { id: number; title?: string; year?: number; tvdbId?: number; path?: string; statistics?: { episodeFileCount?: number } };
type EpisodeFile = { id: number; mediaInfo?: { audioLanguages?: string } };
type Episode = { episodeFileId?: number; seasonNumber: number; episodeNumber: number };

export type SoundPassDeps = {
  state: Store;
  /** The switch in Settings. */
  enabled: () => boolean;
  /** Plex, when connected. */
  plex: () => PlexClient | null;
  engines: () => { radarr: Engine; sonarr: Engine };
  /** The engines are ready and nobody holds them stopped (Stop everything, a short break, a library move). */
  ready: () => Promise<boolean>;
  /** Viewing mode says somebody watches (from the store: viewingHold). */
  watching: () => boolean;
  libraryRoot: () => string | null;
  /** The items CineHarbor's own TVs play now (tv/relay.ts `nowPlayingOnTvs`); Plex's sessions are read too. */
  tvsPlaying?: () => Iterable<string>;
  /** Where an engine's folder is on the Mac (notify/imports.ts `toHostPath`). */
  hostPath: (p: string, root: string) => string;
  log: (m: string) => void;
};

/**
 * One pass at a time; asks that come while one runs are remembered and make one more pass after it. In memory
 * only: a restart owes nothing (what is recorded is skipped by the next pass; the files not judged yet are met
 * by the next whole pass, or at their next playback).
 */
export class SoundPass {
  constructor(private d: SoundPassDeps) {}
  // Reached by the tests: time, waits and timers.
  now = () => Date.now();
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
  timeout: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms).unref();
  interval: (fn: () => void, ms: number) => unknown = (fn, ms) => setInterval(fn, ms).unref();

  private pending: Ask | null = null;
  /** Asks for new files that came while no pass could run (held, off, no Plex): carried by the next ask. */
  private kept: Ask = { whole: false, folders: new Set(), again: new Set() };
  private running: Promise<void> | null = null;
  private newFolders = new Set<string>();
  private newTimer = false;
  private lastFile = 0;
  private lastShow = 0;

  /** At start: a pass cut by the restart is closed (nothing is owed), then the first look 5 minutes later and every hour. */
  start() {
    try {
      const rec = this.record();
      const at = this.now();
      if (rec.running) this.write({ ...rec, firstAt: rec.firstAt ?? at, running: null, last: { kind: rec.running.kind, startedAt: rec.running.since, endedAt: at, ended: 'restart', ...noCounts() } });
      else if (!rec.firstAt) this.write({ ...rec, firstAt: at });
    } catch (err) {
      this.d.log(`English sound: the pass's record could not be read or written (${failureKind(err)})`);
    }
    this.timeout(() => this.look(), FIRST_LOOK);
    this.interval(() => this.look(), LOOK_EVERY);
  }

  /**
   * Whether a whole pass is due: none ended in the last day, and none was tried in the last hour. Not due: a pass
   * for the new files kept from an ask no pass could take, if any. No Plex connected: nothing is owed.
   */
  look() {
    try {
      if (!this.d.enabled() || !this.d.plex()) return;
      const rec = this.record();
      const now = this.now();
      const due = !(rec.wholeEndedAt && now - rec.wholeEndedAt < DAY) && !(rec.wholeTriedAt && now - rec.wholeTriedAt < HOUR);
      if (due) this.ask({ whole: true });
      else if (this.kept.folders.size || this.kept.again.size) this.ask({});
    } catch (err) {
      this.d.log(`English sound: the look could not be made (${failureKind(err)})`);
    }
  }

  /** Plex was asked to scan these folders: one pass for new files three minutes after the first of them. */
  scanned(folders: string[]) {
    for (const f of folders) this.newFolders.add(f);
    if (this.newTimer || !this.newFolders.size) return;
    this.newTimer = true;
    this.timeout(() => {
      this.newTimer = false;
      const folders = this.newFolders;
      this.newFolders = new Set();
      this.ask({ folders });
    }, NEW_AFTER);
  }

  /**
   * Asks for a pass; one running takes it after itself. Never rejects. `again`: candidates looked at once more ten
   * minutes after a pass for new files found them not ready (their note does not hold them back this once).
   */
  ask(a: { whole?: boolean; folders?: Set<string>; again?: Set<string> }): Promise<void> {
    const p = (this.pending ??= { whole: false, folders: new Set(), again: new Set() });
    if (a.whole) p.whole = true;
    // What an earlier ask could not take comes along.
    for (const f of [...this.kept.folders, ...(a.folders ?? [])]) p.folders.add(f);
    for (const k of [...this.kept.again, ...(a.again ?? [])]) p.again.add(k);
    this.kept = { whole: false, folders: new Set(), again: new Set() };
    if (this.running) return this.running;
    this.running = (async () => {
      while (this.pending) {
        const next = this.pending;
        this.pending = null;
        await this.one(next).catch((err) => this.d.log(`English sound: the pass stopped (${err instanceof StepFailed ? err.message : failureKind(err)})`));
      }
    })().finally(() => (this.running = null));
    return this.running;
  }

  /** Whether a pass runs now (for the tests and the report). */
  get busy() {
    return !!this.running;
  }

  private record = () => this.d.state.get<PassRecord>(PASS) ?? {};
  private write = (r: PassRecord) => this.d.state.set(PASS, r);

  private async one(p: Ask) {
    // Off, no Plex, or the engines held on purpose: no pass. The folders of new files asked are kept for the next ask
    // (in memory: after a restart the daily look covers them); a whole ask is asked again by the hourly look.
    const keep = () => {
      for (const f of p.folders) this.kept.folders.add(f);
      for (const k of p.again) this.kept.again.add(k);
    };
    if (!this.d.enabled() || !this.d.plex()) return keep();
    if (!(await this.d.ready())) return keep();
    let whole = p.whole;
    if (whole && this.d.watching()) {
      // Somebody watches: the whole library waits (the hourly look asks again); new files go on.
      this.d.log('English sound: somebody is watching, the look at the whole library waits an hour');
      whole = false;
    }
    if (!whole && !p.folders.size && !p.again.size) return;
    await this.pass(whole ? 'whole' : 'new', whole ? null : p.folders, p.again);
  }

  /**
   * The items that play now, the way the rest of Core asks (Plex's sessions, and CineHarbor's own TVs). An answer
   * that is not a list of sessions has told nothing: the pass ends (what plays cannot be told).
   */
  private async playingNow(plex: PlexClient): Promise<Set<string>> {
    const r = await plex.raw<unknown>('/status/sessions');
    const box = r && typeof r === 'object' ? (r as { MediaContainer?: unknown }).MediaContainer : undefined;
    const list = box && typeof box === 'object' ? (box as { Metadata?: unknown }).Metadata : null;
    if (!box || typeof box !== 'object' || (list !== undefined && !Array.isArray(list))) throw new StepFailed('what plays now', 'not a list');
    const keys = new Set<string>();
    for (const m of (list ?? []) as { ratingKey?: unknown }[]) if (m && m.ratingKey != null) keys.add(String(m.ratingKey));
    for (const k of this.d.tvsPlaying?.() ?? []) keys.add(String(k));
    return keys;
  }

  private async pass(kind: PassKind, folders: Set<string> | null, again: Set<string>) {
    const started = this.now();
    this.write({ ...this.record(), running: { since: started, kind } });
    const n = noCounts();
    // Not ready in a pass for new files: one more pass for those, ten minutes later.
    const retry = { folders: new Set<string>(), again: new Set<string>() };
    let ended: PassEnd = 'done';
    let error: string | undefined;
    // Which step a failure ends: the record keeps it with the failure's kind, never the error's own text.
    let step: Step = "the films' list";
    const at = async <T,>(s: Step, p: () => Promise<T>): Promise<T> => {
      step = s;
      return p();
    };
    // Before each file and each show: the time, the switch and the engines are asked again (they may have changed
    // during the last wait), then the pace is kept.
    const go = async (gap: number, last: 'lastFile' | 'lastShow'): Promise<boolean> => {
      const stop: PassEnd | null = this.now() - started >= PASS_MAX ? 'cut' : !this.d.enabled() ? 'off' : !(await this.d.ready()) ? 'held' : null;
      if (stop) {
        ended = stop;
        return false;
      }
      const wait = this[last] + gap - this.now();
      if (wait > 0) await this.sleep(wait);
      this[last] = this.now();
      return true;
    };
    try {
      const plex = this.d.plex();
      if (!plex) {
        ended = 'no Plex';
        return;
      }
      const e = this.d.engines();
      const store = recordStore(this.d.state);
      const files = filesMemory(store);
      const memory = soundMemory(store);
      const notes = notReadyMemory(store);
      // Plex's index is built at most once in a pass (`index`), each show's episodes read once.
      const opts: FindOptions = { limitMs: REQUEST_LIMIT, strict: true, episodes: new Map(), index: { built: false } };
      // A candidate found not ready (not in Plex, tracks not read, no mark) is noted with the time and looked at again
      // at most once a day, whatever kind of pass; once more ten minutes after a pass for new files (`again`).
      const waits = (key: string) => {
        const note = notes.get(key);
        return !!note && this.now() - note.at < DAY && !again.has(key);
      };
      const notReady = (key: string, why: NotReady, home: string | null) => {
        notes.set(key, why, this.now());
        if (kind === 'new' && !again.has(key)) {
          retry.again.add(key);
          if (home) retry.folders.add(home);
        }
      };
      const judge = async (q: Parameters<typeof plexItemKey>[1], key: string, home: string | null) => {
        const found = await at('the finding in Plex', () => plexItemKey(plex, q, opts));
        if (!found) {
          n.notFound++;
          return notReady(key, 'notFound', home);
        }
        // A file that plays now is not judged: whatever Plex does with a choice made in the middle, the viewing is
        // not changed. Left for the next pass, not recorded.
        const playing = await at('what plays now', () => this.playingNow(plex));
        if (playing.has(found.key)) return void n.playing++;
        const r = await at('the read of the item', () => plex.preferSound(found.key, memory));
        step = 'the record';
        noteSoundChanges(store, r, this.now());
        if (r.changed.length) this.d.log(`English sound: ${r.kind === 'film' ? 'a film' : 'an episode'} set to English (it would have started in ${fromWhat(r)})`);
        // A write Plex did not take: that file is counted in none (only the failure says it), not recorded, and the
        // pass ends here.
        if (r.failed) throw new StepFailed('the write of the choice', r.failed);
        // Each candidate in one count only.
        const notRead = !r.parts || r.noTracks > 0;
        const why: NotReady | null = r.changed.length ? null : notRead ? 'noTracks' : r.noMark ? 'noMark' : r.held ? 'held' : null;
        n[r.changed.length ? 'changed' : (why ?? (r.left || !r.already ? 'left' : 'already'))]++;
        // Plex lists no file of it or no sound track yet (it has not read the file), none is marked selected (what it
        // would play is not known), or another version holds the item: not recorded, looked at again.
        if (why) return notReady(key, why, home);
        files.set(key, r.changed.length ? 1 : 0);
        notes.drop(key);
      };

      const movies = await at("the films' list", () => e.radarr.get<Movie[]>('/movie', REQUEST_LIMIT));
      if (!Array.isArray(movies)) throw new StepFailed("the films' list", 'not a list');
      for (const m of movies) {
        const f = m.movieFile;
        if (!f || !soundCandidate(f.mediaInfo?.audioLanguages)) continue;
        n.candidates++;
        if (files.has(`m${f.id}`)) continue;
        if (waits(`m${f.id}`)) {
          n.waiting++;
          continue;
        }
        if (!(await go(FILE_GAP, 'lastFile'))) return;
        await judge({ kind: 'movie', imdb: m.imdbId || undefined, tmdb: m.tmdbId ? String(m.tmdbId) : undefined, title: m.title, year: m.year }, `m${f.id}`, null);
      }

      const root = this.d.libraryRoot();
      const series = await at("the shows' list", () => e.sonarr.get<Series[]>('/series', REQUEST_LIMIT));
      if (!Array.isArray(series)) throw new StepFailed("the shows' list", 'not a list');
      for (const s of series) {
        if (s.statistics?.episodeFileCount === 0) continue;
        const home = s.path && root ? this.d.hostPath(s.path, root) : null;
        // Only the shows whose folders Plex was asked to scan (a season folder, or the show's own).
        if (folders && (!home || ![...folders].some((f) => covers(home, f) || covers(f, home)))) continue;
        if (!(await go(SHOW_GAP, 'lastShow'))) return;
        const epFiles = await at("a show's files", () => e.sonarr.get<EpisodeFile[]>(`/episodefile?seriesId=${s.id}`, REQUEST_LIMIT));
        if (!Array.isArray(epFiles)) throw new StepFailed("a show's files", 'not a list');
        const todo = epFiles.filter((f) => soundCandidate(f.mediaInfo?.audioLanguages));
        n.candidates += todo.length;
        const unjudged = todo.filter((f) => !files.has(`e${f.id}`));
        const left = unjudged.filter((f) => !waits(`e${f.id}`));
        n.waiting += unjudged.length - left.length;
        if (!left.length) continue;
        const episodes = await at("a show's files", () => e.sonarr.get<Episode[]>(`/episode?seriesId=${s.id}`, REQUEST_LIMIT));
        if (!Array.isArray(episodes)) throw new StepFailed("a show's files", 'not a list');
        for (const f of left) {
          const ep = episodes.filter((x) => x.episodeFileId === f.id).sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)[0];
          // The engine names no episode for the file (moving, just deleted): looked at again next time.
          if (!ep) {
            n.unnamed++;
            continue;
          }
          if (!(await go(FILE_GAP, 'lastFile'))) return;
          await judge({ kind: 'episode', tvdb: s.tvdbId ? String(s.tvdbId) : undefined, season: ep.seasonNumber, episode: ep.episodeNumber, title: s.title, year: s.year }, `e${f.id}`, home);
        }
      }
    } catch (err) {
      // The first request that fails ends the pass: what was not judged is not recorded.
      ended = 'failed';
      error = err instanceof StepFailed ? err.message : `${step}: ${failureKind(err)}`;
    } finally {
      if (retry.again.size) this.timeout(() => void this.ask({ folders: retry.folders, again: retry.again }), RETRY_AFTER);
      const at = this.now();
      const rec = this.record();
      this.write({
        ...rec,
        running: null,
        ...(kind === 'whole' ? { wholeTriedAt: at, ...(ended === 'done' ? { wholeEndedAt: at } : {}) } : {}),
        last: { kind, startedAt: started, endedAt: at, ended, ...n, ...(error ? { error } : {}) },
      });
      this.d.log(`English sound: ${kind === 'whole' ? 'the whole library' : 'new files'} looked at (${ended}${error ? `: ${error}` : ''}): ${countsLine(n)}`);
    }
  }
}
