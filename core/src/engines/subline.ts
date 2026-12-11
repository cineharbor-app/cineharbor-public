import { parseRests, readEngineZone, readRestsFile, siteName, zonedToEpoch } from './subsites.ts';
import { downloadsOn, learnedLimit, siteUseToday } from './sitecount.ts';

/**
 * The line of subtitles, in its trial (step 4 of the design "subtitles by order of importance, with an allowance kept
 * for the owner"): a SHADOW. Every round Core works out what its own line WOULD ask the subtitle sites for, in what
 * order, and how much of each site's day it could take; it asks nothing and changes nothing. The subtitle engine goes on
 * searching by itself exactly as before. The report then sets what the line would do beside what the engine did.
 *
 * The order (the owner's, design section 2), first served first:
 *  A. asked by the owner ("find subtitles for me", a later button: empty in the trial);
 *  B. being watched: the next 3 wanted episodes of each show watched in the last 14 days, and a film opened and not
 *     finished (Core's own play log, `watch.log`, the same one "Recently watched" reads; no read of its own);
 *  C. arrived in the last 3 days (the engines' imports, as Core's import watcher hands them over), at most 10 a show a day;
 *  D. the rest, newest first.
 * Hebrew first; English only for what is being watched, or once Hebrew has been missing for 48 hours.
 * One ask a minute at most. An item asked and still wanted is asked again after 6 hours in its first week, then once a
 * week; being watched, every 3 hours. An ask while a site of that language rests is not a try: the next one is at the
 * rest's end (a resting site is never "no subtitle").
 *
 * Each site with a daily limit (OpenSubtitles, SubDL): its limit as learned by the count (engines/sitecount.ts), or 10
 * until learned; a quarter of it, at least 5, kept for the owner's own searches; what he has not used is released to
 * the line in the last 3 hours before the site's day renews (UTC midnight, the count's day). The engine's upgrades go on
 * (the owner, Nov 27) and count against the line's part. Being watched and asked get at least 3 a day on each site.
 *
 * Reads: the wanted lists of the engine (`/episodes/wanted`, `/movies/wanted`, whole). The library's own reader of the
 * same lists hands its answers over (`take`); a round asks one list itself only when none was handed in the last 30
 * minutes, one list a round. The rest is Core's own record: the play log, the count's record, the rests' file.
 *
 * Stored `subtitles.lineTrial` (ONE owner: the round here): the wanted items with the line's own bookkeeping, what
 * it would have asked per day, the items that left the lists lately and their class. `subtitles.lineArrived` (ONE owner:
 * `arrive`): what arrived in the last 3 days. Titles are kept (the report is private), no path, no file.
 */

export const LINE_KEY = 'subtitles.lineTrial';
export const ARRIVED_KEY = 'subtitles.lineArrived';

export type Cls = 'A' | 'B' | 'C' | 'D';
type Kind = 'e' | 'm';
interface Item {
  /** Show's id (episodes). */
  s?: number;
  /** The show's or the film's title. */
  n: string;
  /** Season and episode. */
  se?: [number, number];
  he: boolean;
  en: boolean;
  /** First seen missing; an item already there at the first read is taken as old (30 days). */
  first: number;
  /** Due again (0: never asked). */
  next: number;
  tries: number;
  /** Its class at the last round. */
  c?: Cls;
}
interface DayAsk {
  A: number;
  B: number;
  C: number;
  D: number;
  /** Asks with English in them. */
  en: number;
  /** Asks made while a site of their language rested (no try counted). */
  rested: number;
  /** Class C asks per show (the cap of 10 a day). */
  cShow: Record<string, number>;
}
interface Summary {
  at: number;
  /** Why nothing was asked this round, when it was not. */
  paused?: string;
  due: Record<Cls, number>;
  next?: { cls: Cls; en: boolean };
}
interface Stored {
  items?: Record<string, Item>;
  readAt?: Partial<Record<Kind, number>>;
  /** Items that left the lists in the last 3 days (found, or no longer there), with their class then. */
  left?: Record<string, [Cls, number]>;
  lastAt?: number;
  days?: Record<string, DayAsk>;
  sum?: Summary;
}
type Arrived = Record<string, { at: number; s?: number }>;
type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Get = { get: <T>(key: string) => T | null };
interface LoggedPlay {
  kind?: string;
  title?: string;
  episode?: string | null;
  at?: number;
  progress?: number | null;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const READ_MS = 60_000;
/** A list handed over or read this lately is not asked again. */
const READ_EVERY_MS = 30 * MIN;
/** Lists older than this: nothing is asked (the engine was silent: nothing is assumed). */
const STALE_MS = 2 * HOUR;
/** At most this many asks a round (one a minute, never banked over a long stop). */
const ROUND_ASKS = 30;
const WATCHED_MS = 14 * DAY;
const ARRIVED_MS = 3 * DAY;
const NEXT_EPISODES = 3;
const C_PER_SHOW = 10;
const ENGLISH_AFTER_MS = 48 * HOUR;
const RELEASE_MS = 3 * HOUR;
const UNLEARNED_LIMIT = 10;
const FLOOR_AB = 3;
/** Sites with a daily download limit, and the sites of each language. */
export const LIMITED = ['opensubtitlescom', 'subdl'];
const HE_SITES = ['wizdom', 'opensubtitlescom', 'subdl', 'subsource'];
const EN_SITES = ['opensubtitlescom', 'subdl', 'subsource', 'yifysubtitles'];
const ORDER: Cls[] = ['A', 'B', 'C', 'D'];
export const CLASS_WORDS: Record<Cls, string> = { A: 'asked by you', B: 'being watched', C: 'arrived', D: 'the rest' };

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const zero = (): DayAsk => ({ A: 0, B: 0, C: 0, D: 0, en: 0, rested: 0, cShow: {} });
const asked = (d: DayAsk | undefined) => (d ? d.A + d.B + d.C + d.D : 0);

/** A title as both sides spell it: no accents, no year, no punctuation, lower case. */
export const plainTitle = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(\d{4}\)/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^\p{L}\p{N}]+/gu, '');

/** "S01E02 · Title" (the play log) or "1x2" (the subtitle engine) → [1, 2]. */
export function seasonEpisode(s: unknown): [number, number] | null {
  if (typeof s !== 'string') return null;
  const m = s.match(/^\s*S(\d+)E(\d+)/i) ?? s.match(/^\s*(\d+)x(\d+)/i);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
const after = (a: [number, number], b: [number, number]) => a[0] - b[0] || a[1] - b[1];

/** What is being watched, from the play log: shows (by plain title) with the last episode played, and films not finished. */
export function watchedNow(state: Get, t: number) {
  const log = state.get<LoggedPlay[]>('watch.log') ?? [];
  const shows = new Map<string, { title: string; at: number; last: [number, number] | null; done: boolean }>();
  const films = new Map<string, { title: string; at: number }>();
  for (const p of Array.isArray(log) ? log : []) {
    if (!p || typeof p.at !== 'number' || t - p.at > WATCHED_MS || typeof p.title !== 'string') continue;
    const key = plainTitle(p.title);
    if (!key) continue;
    const done = typeof p.progress === 'number' && p.progress >= 90;
    if (p.kind === 'episode') {
      const old = shows.get(key);
      if (!old || p.at > old.at) shows.set(key, { title: p.title, at: p.at, last: seasonEpisode(p.episode), done });
    } else if (p.kind === 'movie' && !done) {
      const old = films.get(key);
      if (!old || p.at > old.at) films.set(key, { title: p.title, at: p.at });
    } else if (p.kind === 'movie' && done) films.delete(key);
  }
  return { shows, films };
}

export interface Entry {
  key: string;
  cls: Cls;
  item: Item;
  /** English is due with this ask (Hebrew is always asked first). */
  en: boolean;
  due: boolean;
}

/** The line's whole order now: every item missing Hebrew, by class, then inside its class. */
export function lineOrder(s: Stored, arrived: Arrived, state: Get, t: number) {
  const items = s.items ?? {};
  const w = watchedNow(state, t);
  const today = s.days?.[utcDay(t)] ?? zero();
  // Being watched: per watched show, the wanted episodes from the one played last (if not finished) on, the first 3.
  const b = new Map<string, number>();
  const byShow = new Map<string, [string, Item][]>();
  for (const [k, it] of Object.entries(items)) {
    if (!it.he) continue;
    const p = plainTitle(it.n);
    if (k.startsWith('e')) (byShow.get(p) ?? byShow.set(p, []).get(p)!).push([k, it]);
    else if (w.films.has(p)) b.set(k, w.films.get(p)!.at);
  }
  const matched = new Map<string, number>();
  for (const [p, show] of w.shows) {
    const eps = (byShow.get(p) ?? []).filter(([, it]) => it.se && (!show.last || (show.done ? after(it.se, show.last) > 0 : after(it.se, show.last) >= 0)));
    eps.sort((x, y) => after(x[1].se!, y[1].se!));
    for (const [k] of eps.slice(0, NEXT_EPISODES)) b.set(k, show.at);
    for (const [, it] of byShow.get(p) ?? []) if (it.s != null) matched.set(p, it.s);
  }
  const cTaken: Record<string, number> = { ...today.cShow };
  const entries: (Entry & { o: number[] })[] = [];
  // Newest arrivals first, so the cap of a show keeps its newest.
  const keys = Object.keys(items).sort((x, y) => (arrived[y]?.at ?? 0) - (arrived[x]?.at ?? 0));
  for (const k of keys) {
    const it = items[k];
    // Hebrew there, English missing: the line never asks (Hebrew is the cutoff).
    if (!it.he) continue;
    const film = k.startsWith('m');
    const id = Number(k.slice(1));
    // A (asked by the owner) has no source yet: a later button.
    let cls = 'D' as Cls;
    let o: number[];
    const arr = arrived[k];
    if (b.has(k)) {
      cls = 'B';
      o = [-b.get(k)!, it.se?.[0] ?? 0, it.se?.[1] ?? 0];
    } else if (arr && t - arr.at < ARRIVED_MS && (film || (cTaken[String(it.s)] ?? 0) < C_PER_SHOW)) {
      cls = 'C';
      if (!film) cTaken[String(it.s)] = (cTaken[String(it.s)] ?? 0) + 1;
      o = [-arr.at, -id];
    } else o = [-it.first, film ? 0 : 1, -id];
    const en = it.en && (cls === 'A' || cls === 'B' || t - it.first >= ENGLISH_AFTER_MS);
    entries.push({ key: k, cls, item: it, en, due: it.next <= t, o });
  }
  entries.sort((x, y) => {
    const c = ORDER.indexOf(x.cls) - ORDER.indexOf(y.cls);
    if (c) return c;
    for (let i = 0; i < Math.max(x.o.length, y.o.length); i++) if ((x.o[i] ?? 0) !== (y.o[i] ?? 0)) return (x.o[i] ?? 0) - (y.o[i] ?? 0);
    return 0;
  });
  return { entries: entries as Entry[], watched: w, matched };
}

/** Each limited site's part for the line today, by the owner's rule (design section 4, his answers in section 13). */
export function siteRooms(state: Get, t: number) {
  const dayEnd = Date.parse(`${utcDay(t)}T00:00:00Z`) + DAY;
  const release = dayEnd - t <= RELEASE_MS;
  return LIMITED.map((site) => {
    const learned = learnedLimit(state, site, t);
    const limit = learned ?? UNLEARNED_LIMIT;
    const kept = Math.max(5, Math.ceil(limit / 4));
    const use = siteUseToday(state, site, t);
    const hand = use.row?.hand ?? 0;
    const upgrade = use.row?.upgrade ?? 0;
    const share = release ? limit : Math.max(0, limit - kept);
    // The owner's own searches past his part come out of the line's; in the release hours his part is the line's too.
    const room = Math.max(0, share - upgrade - (release ? hand : Math.max(0, hand - kept)));
    return { site, limit, learned: learned != null, kept, hand, upgrade, auto: use.row?.auto ?? 0, release, share, room, partial: use.partial, counting: use.counting };
  });
}

export interface LineCtx {
  store: Store;
  /** The subtitle engine: reads only. */
  bazarr: () => { get<T>(p: string, limitMs?: number): Promise<T> };
  enginesReady: () => Promise<boolean>;
  /** Subtitles stopped on purpose: nothing is asked, nothing is counted as waited. */
  stopped: () => boolean;
  restsFile?: () => string | null;
  zone?: () => string | null;
  now?: () => number;
  log?: (m: string) => void;
}

export function shadowLine(ctx: LineCtx) {
  const now = ctx.now ?? Date.now;
  const restsFile = ctx.restsFile ?? readRestsFile;
  const zoneOf = ctx.zone ?? readEngineZone;
  /** The lists the library's reader got lately, used once. Memory: a restart costs one read. */
  const given: Partial<Record<Kind, { rows: unknown[]; at: number }>> = {};

  const take = (kind: 'tv' | 'movie', rows: unknown, at: number) => {
    if (Array.isArray(rows)) given[kind === 'tv' ? 'e' : 'm'] = { rows, at };
  };

  /** What arrived (the import watcher's events): its own record, so a round in flight never writes over it. */
  const arrive = (events: { kind: 'movie' | 'tv'; libraryId: number | null; episodeId?: number | null }[]) => {
    const t = now();
    const a = ctx.store.get<Arrived>(ARRIVED_KEY) ?? {};
    for (const e of events) {
      if (e.kind === 'tv' && typeof e.episodeId === 'number') a[`e${e.episodeId}`] = { at: t, ...(e.libraryId != null ? { s: e.libraryId } : {}) };
      else if (e.kind === 'movie' && typeof e.libraryId === 'number') a[`m${e.libraryId}`] = { at: t };
    }
    for (const [k, x] of Object.entries(a)) if (t - x.at > ARRIVED_MS) delete a[k];
    ctx.store.set(ARRIVED_KEY, a);
  };

  /** One whole wanted list into the record: items no longer listed leave it (with their class kept 3 days). */
  const apply = (s: Stored, kind: Kind, rows: unknown[], at: number, arrived: Arrived) => {
    const items = (s.items ??= {});
    const firstRead = s.readAt?.[kind] == null;
    const seen = new Set<string>();
    for (const x of rows) {
      if (!x || typeof x !== 'object') continue;
      const r = x as Record<string, unknown>;
      const id = kind === 'e' ? r.sonarrEpisodeId : r.radarrId;
      if (typeof id !== 'number') continue;
      const miss = Array.isArray(r.missing_subtitles) ? (r.missing_subtitles as { code2?: string; code3?: string; forced?: boolean; hi?: boolean }[]) : [];
      const he = miss.some((m) => m && (m.code2 === 'he' || m.code3 === 'heb'));
      const en = miss.some((m) => m && (m.code2 === 'en' || m.code3 === 'eng'));
      if (!he && !en) continue;
      const key = `${kind}${id}`;
      seen.add(key);
      const old = items[key];
      const title = String((kind === 'e' ? r.seriesTitle : r.title) ?? '?');
      const se = kind === 'e' ? seasonEpisode(r.episode_number) : null;
      items[key] = {
        ...(kind === 'e' && typeof r.sonarrSeriesId === 'number' ? { s: r.sonarrSeriesId } : {}),
        n: title,
        ...(se ? { se } : {}),
        he,
        en,
        first: old?.first ?? arrived[key]?.at ?? (firstRead ? at - 30 * DAY : at),
        next: old?.next ?? 0,
        tries: old?.tries ?? 0,
        ...(old?.c ? { c: old.c } : {}),
      };
    }
    for (const k of Object.keys(items)) if (k.startsWith(kind) && !seen.has(k)) {
      (s.left ??= {})[k] = [items[k].c ?? 'D', at];
      delete items[k];
    }
    (s.readAt ??= {})[kind] = at;
  };

  /** The rest ends of the sites of a language, now: the latest end of those that rest (null: none rests). */
  const restEnd = (sites: string[], t: number): number | null => {
    const zone = zoneOf();
    let end: number | null = null;
    for (const [site, r] of Object.entries(parseRests(restsFile()))) {
      if (!sites.includes(site)) continue;
      // The end cannot be placed: taken as resting for an hour (never as "no subtitle").
      const e = zone ? zonedToEpoch(r.local, zone) : t + HOUR;
      if (e == null || e <= t) continue;
      end = Math.min(end ?? Infinity, e);
    }
    return end;
  };

  const once = async () => {
    const s: Stored = ctx.store.get<Stored>(LINE_KEY) ?? {};
    const t = now();
    let paused: string | undefined;
    if (ctx.stopped()) paused = 'subtitles are stopped on purpose';
    else if (!(await ctx.enginesReady())) paused = 'the engines are not ready';
    // Read after the wait (rule 3).
    const arrived = ctx.store.get<Arrived>(ARRIVED_KEY) ?? {};
    if (!paused) {
      // The lists handed over by the library's reader cost nothing; then one list of its own, the older one.
      for (const kind of ['e', 'm'] as const) {
        const g = given[kind];
        delete given[kind];
        if (g && g.at <= t && t - g.at < READ_EVERY_MS && g.at > (s.readAt?.[kind] ?? 0)) apply(s, kind, g.rows, g.at, arrived);
      }
      const kind: Kind = (s.readAt?.e ?? 0) <= (s.readAt?.m ?? 0) ? 'e' : 'm';
      if (t - (s.readAt?.[kind] ?? 0) >= READ_EVERY_MS) {
        const r = await ctx
          .bazarr()
          .get<{ data?: unknown; total?: unknown }>(kind === 'e' ? '/episodes/wanted?start=0&length=-1' : '/movies/wanted?start=0&length=-1', READ_MS)
          .catch(() => null);
        // An engine that did not answer, or answered something that is not a list, has told nothing (rule 6); an empty
        // list is believed only with its own total of 0.
        if (r && typeof r === 'object' && Array.isArray(r.data) && (r.data.length > 0 || r.total === 0)) apply(s, kind, r.data, t, arrived);
      }
    }
    const read = [s.readAt?.e, s.readAt?.m].filter((x): x is number => typeof x === 'number');
    if (!paused && !read.length) paused = "the subtitle engine's wanted lists have not been read yet";
    else if (!paused && t - Math.min(...read) > STALE_MS) paused = `the subtitle engine's wanted lists were last read at ${hhmm(Math.min(...read))} UTC`;
    const { entries } = lineOrder(s, arrived, ctx.store, t);
    if (!paused) {
      let budget = Math.min(ROUND_ASKS, Math.floor((t - (s.lastAt ?? t - 15 * MIN)) / MIN));
      const day = ((s.days ??= {})[utcDay(t)] ??= zero());
      for (const e of entries) {
        if (budget <= 0) break;
        if (!e.due) continue;
        budget--;
        const it = e.item;
        day[e.cls]++;
        if (e.en) day.en++;
        if (e.cls === 'C' && it.s != null) day.cShow[String(it.s)] = (day.cShow[String(it.s)] ?? 0) + 1;
        const rest = restEnd(e.en ? [...new Set([...HE_SITES, ...EN_SITES])] : HE_SITES, t);
        if (rest != null) {
          // A site of its language rests: not a try; asked again when the rest ends.
          day.rested++;
          it.next = Math.max(rest, t + 10 * MIN);
        } else {
          it.tries++;
          it.next = t + (e.cls === 'B' ? 3 * HOUR : t - it.first <= 7 * DAY ? 6 * HOUR : 7 * DAY);
        }
      }
    }
    for (const e of entries) e.item.c = e.cls;
    const due: Record<Cls, number> = { A: 0, B: 0, C: 0, D: 0 };
    for (const e of entries) if (e.item.next <= t) due[e.cls]++;
    const first = entries.find((e) => e.item.next <= t);
    s.sum = { at: t, ...(paused ? { paused } : {}), due, ...(first ? { next: { cls: first.cls, en: first.en } } : {}) };
    s.lastAt = t;
    for (const [k, x] of Object.entries(s.left ?? {})) if (t - x[1] > ARRIVED_MS) delete s.left![k];
    for (const d of Object.keys(s.days ?? {})) if (d < utcDay(t - 14 * DAY)) delete s.days![d];
    ctx.store.set(LINE_KEY, s);
  };

  let flight: Promise<void> | null = null;
  /** One round at a time: a second call while one is out gets the same round. */
  const round = (): Promise<void> => {
    if (flight) return flight;
    flight = once().finally(() => {
      flight = null;
    });
    return flight;
  };

  /** Four minutes after Core is ready (after the count's first round), then every 15. */
  const start = ({ firstMs = 4 * MIN, everyMs = 15 * MIN } = {}) => {
    const tick = () => void round().catch((err) => (ctx.log ?? (() => {}))(`Subtitle line (trial): a round failed: ${err instanceof Error ? err.message : err}`));
    const a = setTimeout(tick, firstMs);
    const b = setInterval(tick, everyMs);
    a.unref?.();
    b.unref?.();
    return () => {
      clearTimeout(a);
      clearInterval(b);
    };
  };

  return { take, arrive, round, start };
}

const stored = (state: Get) => state.get<Stored>(LINE_KEY) ?? {};
const minutesLeft = (t: number) => Math.floor((Date.parse(`${utcDay(t)}T00:00:00Z`) + DAY - t) / MIN);
const langWords = (en: boolean) => (en ? 'Hebrew, else English' : 'Hebrew');

/** How many it would ask today: asked so far, and one a minute for the rest of the day while items are due. */
function wouldToday(s: Stored, t: number) {
  const so = asked(s.days?.[utcDay(t)]);
  const sum = s.sum;
  const due = sum ? ORDER.reduce((n, c) => n + sum.due[c], 0) : 0;
  return { so, due, total: so + (sum && !sum.paused ? Math.min(due, minutesLeft(t)) : 0) };
}

/** State now's line: never a "!!" (a trial changes nothing). */
export function lineToday(state: Get, t: number): string {
  const s = stored(state);
  if (!s.sum) return 'not run yet (its first round is a few minutes after Core starts)';
  const w = wouldToday(s, t);
  const due = ORDER.filter((c) => s.sum!.due[c]).map((c) => `${c} ${s.sum!.due[c]}`).join(', ') || 'none';
  const next = s.sum.next ? `${CLASS_WORDS[s.sum.next.cls]}, ${langWords(s.sum.next.en)}` : 'nothing due';
  return `would ask ${w.total} today (${w.so} so far); next: ${next}; due now: ${due}${s.sum.paused ? `; asks nothing now: ${s.sum.paused}` : ''}`;
}

/** The report's section "Subtitle line — what it would do (trial)". */
export function lineSection(state: Get, t: number): string {
  const s = stored(state);
  const out = [
    'A trial: CineHarbor asks the subtitle sites nothing and changes nothing; the subtitle engine searches by itself as before. This is what CineHarbor\'s own line WOULD ask, in its order, if it searched instead.',
    'Order: asked by you (A, a later button: none yet) → being watched (B: the next 3 wanted episodes of each show played in the last 14 days, films opened and not finished; from the play log) → arrived in the last 3 days (C, at most 10 a show a day) → the rest (D), newest first. Hebrew first; English only for B, or after 48 hours with no Hebrew. One ask a minute at most; asked again after 6 hours in an item\'s first week, then weekly; B every 3 hours.',
  ];
  if (!s.sum) return [...out, 'Not run yet (its first round is a few minutes after Core starts).'].join('\n');
  const arrived = state.get<Arrived>(ARRIVED_KEY) ?? {};
  const { entries, watched, matched } = lineOrder(s, arrived, state, t);
  const items = Object.values(s.items ?? {});
  const count: Record<Cls, number> = { A: 0, B: 0, C: 0, D: 0 };
  for (const e of entries) count[e.cls]++;
  const enOnly = items.filter((i) => !i.he && i.en).length;
  const read = (k: Kind) => (s.readAt?.[k] ? `${hhmm(s.readAt[k]!)} UTC` : 'not yet');
  out.push(`Wanted now (the engine's lists, episodes read ${read('e')}, films ${read('m')}): ${entries.length} missing Hebrew — B ${count.B}, C ${count.C}, D ${count.D}; with English missing too: ${entries.filter((e) => e.item.en).length}; only English missing (Hebrew there, never asked): ${enOnly}.`);
  const w = wouldToday(s, t);
  const d = s.days?.[utcDay(t)];
  out.push(
    `Today (UTC) it would have asked ${w.so} so far${d ? ` (B ${d.B}, C ${d.C}, D ${d.D}; with English ${d.en}; while a site of the language rested, not counted as a try: ${d.rested})` : ''}; due now ${w.due}; would ask ${w.total} today.${s.sum.paused ? ` Asks nothing now: ${s.sum.paused}.` : ''}`,
  );
  const shows = [...watched.shows.values()].map((x) => `${x.title}${x.last ? ` (last played ${x.last[0]}x${String(x.last[1]).padStart(2, '0')}${x.done ? ', finished' : ''})` : ''}${matched.has(plainTitle(x.title)) ? '' : ': no episode in the wanted list (all have Hebrew, or the title is spelled otherwise)'}`);
  const films = [...watched.films.values()].map((x) => x.title);
  out.push(`Being watched (the play log, last 14 days): shows ${shows.length ? shows.join('; ') : 'none'}; films not finished ${films.length ? films.join('; ') : 'none'}.`);
  const rooms = siteRooms(state, t);
  out.push('Sites with a daily limit, today (UTC):');
  for (const r of rooms)
    out.push(
      `  ${siteName(r.site).padEnd(14)} limit ${r.limit} (${r.learned ? 'learned' : 'not learned yet: 10 until then'}), kept for you ${r.kept}${r.release ? ' (released: the last 3 hours of its day)' : ''}; used today: by hand ${r.hand}, upgrades ${r.upgrade}, the engine's own ${r.auto}${r.partial ? ' (the count did not read all of today)' : ''} → the line could take ${r.room} more (at least ${FLOOR_AB} for being watched and asked)`,
    );
  const room = rooms.reduce((n, r) => n + r.room, 0);
  out.push(`If every ask took a download from these sites, their room would last ${room} asks; the sites with no daily limit (Wizdom, SubSource, YIFY) are asked for every one.`);
  const due = entries.filter((e) => e.item.next <= t);
  out.push(`Next ${Math.min(30, due.length)} asks, in order:`);
  due.slice(0, 30).forEach((e, i) => {
    const it = e.item;
    const label = it.se ? `${it.n} ${it.se[0]}x${String(it.se[1]).padStart(2, '0')}` : it.n;
    out.push(`  ${String(i + 1).padStart(2)}. ${e.cls} ${langWords(e.en).padEnd(22)} ${label}${it.tries ? ` (asked ${it.tries} times before)` : ''}${i + 1 > room && (e.cls === 'C' || e.cls === 'D') ? ' — past the limited sites\' room' : ''}`);
  });
  const later = entries.filter((e) => e.item.next > t);
  if (later.length) out.push(`Not due now: ${later.length} (asked lately; the next at ${hhmm(Math.min(...later.map((e) => e.item.next)))} UTC).`);
  // What the engine did today, by the line's own ranking of the same items.
  const got = downloadsOn(state, t);
  const cls = new Map(entries.map((e) => [e.key, e.cls]));
  const showsWatched = new Set(matched.values());
  const by = { high: 0, low: 0, none: 0, lowEnglish: 0 };
  const per: Record<string, number> = {};
  let hand = 0;
  let upgrades = 0;
  for (const g of got) {
    if (g.act === 'upgrade') upgrades++;
    if (g.act === 'hand') hand++;
    if (g.act !== 'auto') continue;
    const c = cls.get(g.key) ?? s.left?.[g.key]?.[0] ?? (arrived[g.key] && t - arrived[g.key].at < ARRIVED_MS ? 'C' : g.series != null && showsWatched.has(g.series) ? 'B' : null);
    if (!c) by.none++;
    else if (c === 'D') {
      by.low++;
      if (g.lang === 'en' && s.items?.[g.key]?.he) by.lowEnglish++;
    } else by.high++;
    per[c ?? '-'] = (per[c ?? '-'] ?? 0) + 1;
  }
  const auto = got.filter((g) => g.act === 'auto').length;
  out.push(
    `The engine today (UTC, from the count of downloads): ${got.length} downloads — its own search ${auto}, by hand ${hand}, upgrades ${upgrades}. Of its own: ${by.high} for items the line ranks high (being watched or arrived: ${['A', 'B', 'C'].map((c) => `${c} ${per[c] ?? 0}`).join(', ')}), ${by.low} for items it ranks low (the rest: old, not watched${by.lowEnglish ? `; ${by.lowEnglish} of them English while Hebrew is still missing` : ''}), ${by.none} for items not in its list (found at once at import, or an item with Hebrew already).`,
  );
  return out.join('\n');
}
