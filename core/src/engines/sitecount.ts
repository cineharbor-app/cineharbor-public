import { createHash } from 'node:crypto';
import { NOT_A_SITE, parseRests, readEngineZone, readRestsFile, siteName, whyOf, zonedToEpoch } from './subsites.ts';

/**
 * The count of subtitle downloads per site and day: step 3 of the design "subtitles by order of importance". It only
 * counts. Nothing here is sent to the subtitle engine but reads, and nothing it counts changes what anything does.
 *
 * Why: before CineHarbor rations each site's day (a quarter kept for the owner's own searches), it must know from this
 * Mac how many downloads each site gives a day, who spends them (by hand, the engine's own search, its upgrades),
 * when a site runs out, and how many items the engine's walk goes over.
 *
 * Where the numbers come from:
 * - Downloads: the engine's own history (`/episodes/history`, `/movies/history`, newest first). `action` 1 is a
 *   download of its own search, 2 one chosen by hand, 3 an upgrade; anything else (a delete, a re-time, a translation,
 *   a file put in by hand, the tracks inside the video) is no download from a site. A row has no number of its own:
 *   it is known by a short hash of its kind, time, act, item, site and language. Its time is the container's clock
 *   (`parsed_timestamp`, Python's `%x %X` in the C locale), placed with the `TZ` Core gave the container.
 * - Rests: the engine's own record (`config/throttled_providers.dat`, engines/subsites.ts), read from its file.
 * - The walk: the `total` of the wanted lists, one row asked (`length=1`).
 *
 * Load: the sweep of subtitle files (routes/submarks.ts) already reads the first 100 rows of each history every five
 * minutes; it hands them here (`take`) and they are not asked again. The count's own round asks a history only when
 * the sweep did not read it lately, or when more than one page is new; and one wanted list a round, each kind once an
 * hour.
 *
 * Days: UTC days for every site (`siteDay`). SubDL's own day ends at midnight GMT (the engine rests it until then plus
 * 15 minutes): the same. OpenSubtitles renews at a time of its own (`reset_time`, not readable here): taken as UTC.
 * The others have no daily limit known.
 *
 * Stored `subtitles.siteCount` (ONE owner: this file): `{ began, cov, keys, rows, walk, walkAt, rests, unplaced }`.
 * `cov` are the stretches of time each history was read over: a stretch not read is said as not counted, never as
 * zeros (rule 6). No title, no file, no path.
 */

export const SITE_COUNT_KEY = 'subtitles.siteCount';

type Kind = 'tv' | 'movie';
type Span = [number, number];
export interface DayRow {
  hand: number;
  auto: number;
  upgrade: number;
  rests?: { limit: number; site_error: number; other: number };
  /** The first rest of the day for the daily limit, and the downloads of that day by then: the day's limit. */
  ranOut?: { at: number; used: number };
}
interface Stored {
  began?: number;
  cov?: { tv?: Span[]; movie?: Span[] };
  keys?: Record<string, number>;
  rows?: Record<string, Record<string, DayRow>>;
  walk?: Record<string, { ep?: number; mv?: number; at: number }>;
  walkAt?: { ep?: number; mv?: number };
  rests?: Record<string, number>;
  unplaced?: number;
  /**
   * The downloads of the last 3 days item by item, for the shadow line's comparison (engines/subline.ts): per day
   * `<e|m><engine's id>|<show's id>|<site>|<act>|<language>`. Engine ids only, no title.
   */
  got?: Record<string, string[]>;
}
type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };
type Get = { get: <T>(key: string) => T | null };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PAGE = 100;
/** Pages with new rows a round reads at most per history; pages of rows already counted do not count, up to 20 reads. */
const NEW_PAGES = 5;
const ALL_PAGES = 20;
/** Rows are known by their hash this long; an older row is not counted (a stretch that old not read stays a gap). */
const KEYS_MS = 48 * HOUR;
const READ_MS = 20_000;
/** A page the sweep read is used when it is this fresh. */
const FRESH_MS = 6 * MIN;
const WALK_EVERY_MS = 55 * MIN;
const KEEP_DAYS = 30;
/** Downloads kept item by item: 3 days, at most this many a day. */
const GOT_DAYS = 3;
const GOT_MAX = 3000;
const SHOWN_DAYS = 14;

const ACTS: Record<number, 'auto' | 'hand' | 'upgrade'> = { 1: 'auto', 2: 'hand', 3: 'upgrade' };

const pad = (n: number) => String(n).padStart(2, '0');
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayStart = (d: string) => Date.parse(`${d}T00:00:00Z`);
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** The day of a site a moment belongs to: UTC for every site (see the top of the file). */
export const siteDay = (_site: string, ms: number) => utcDay(ms);

/** A time as the engine prints it: `11/27/26 20:15:03` (C locale), or `2026-11-27 20:15:03`; null when neither. */
function localOf(s: unknown): [number, number, number, number, number, number] | null {
  if (typeof s !== 'string') return null;
  let m = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m) return [m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[1]), Number(m[2]), Number(m[4]), Number(m[5]), Number(m[6])];
  m = s.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])] : null;
}

const merge = (spans: Span[]): Span[] => {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([s[0], s[1]]);
  }
  return out;
};
const intersect = (a: Span[], b: Span[]): Span[] => {
  const out: Span[] = [];
  for (const x of a) for (const y of b) if (Math.min(x[1], y[1]) > Math.max(x[0], y[0])) out.push([Math.max(x[0], y[0]), Math.min(x[1], y[1])]);
  return merge(out);
};
/** The parts of [from, to] no span covers. */
const uncovered = (spans: Span[], from: number, to: number): Span[] => {
  const out: Span[] = [];
  let p = from;
  for (const s of merge(spans)) {
    if (s[1] <= p) continue;
    if (s[0] >= to) break;
    if (s[0] > p) out.push([p, s[0]]);
    p = Math.max(p, s[1]);
  }
  if (p < to) out.push([p, to]);
  return out;
};
const bothRead = (s: Stored) => intersect(merge(s.cov?.tv ?? []), merge(s.cov?.movie ?? []));

const rowOf = (s: Stored, day: string, site: string): DayRow => {
  const days = (s.rows ??= {});
  const sites = (days[day] ??= {});
  return (sites[site] ??= { hand: 0, auto: 0, upgrade: 0 });
};
const used = (r: DayRow) => r.hand + r.auto + r.upgrade;

export interface SiteCountCtx {
  store: Store;
  /** The subtitle engine: reads only. */
  bazarr: () => { get<T>(p: string, limitMs?: number): Promise<T> };
  /** Core's own phase: costs nothing. */
  enginesReady: () => Promise<boolean>;
  /** Subtitles stopped on purpose (the engine is down): nothing is asked. */
  stopped: () => boolean;
  restsFile?: () => string | null;
  zone?: () => string | null;
  now?: () => number;
  log?: (m: string) => void;
}

export function siteCounter(ctx: SiteCountCtx) {
  const now = ctx.now ?? Date.now;
  const restsFile = ctx.restsFile ?? readRestsFile;
  const zoneOf = ctx.zone ?? readEngineZone;
  /** The first page of each history the sweep read lately, used once. Memory: a restart only costs one read. */
  const given: Partial<Record<Kind, { rows: unknown[]; at: number }>> = {};

  const take = (kind: Kind, rows: unknown[], at: number) => {
    if (Array.isArray(rows)) given[kind] = { rows, at };
  };

  /** Reads one history back to where it was read before (or as far as a round may go), and counts the new rows. */
  const readKind = async (s: Stored, kind: Kind, zone: string, t: number) => {
    const want = Math.max(s.began ?? t, t - KEYS_MS + HOUR);
    const need = uncovered(s.cov?.[kind] ?? [], want, t)[0]?.[0] ?? t;
    const keys = (s.keys ??= {});
    const path = kind === 'tv' ? '/episodes/history' : '/movies/history';
    const page = async (offset: number): Promise<unknown[] | null> => {
      const r = await ctx.bazarr().get<{ data?: unknown }>(`${path}?start=${offset}&length=${PAGE}`, READ_MS).catch(() => null);
      // An answer that is not a list is not an empty history.
      return r && typeof r === 'object' && Array.isArray(r.data) ? r.data : null;
    };
    const g = given[kind];
    delete given[kind];
    let readAt = t;
    let rows: unknown[] | null;
    if (g && t - g.at < FRESH_MS && g.at <= t) {
      rows = g.rows;
      readAt = g.at;
    } else rows = await page(0);
    let offset = 0;
    let newPages = 0;
    let pages = 0;
    let oldest: number | null = null;
    const cover = (from: number) => {
      s.cov ??= {};
      s.cov[kind] = merge([...(s.cov[kind] ?? []), [from, readAt]]);
    };
    while (rows) {
      let fresh = false;
      for (const x of rows) {
        if (!x || typeof x !== 'object') continue;
        const r = x as Record<string, unknown>;
        const local = localOf(r.parsed_timestamp);
        const at = local ? zonedToEpoch(local, zone) : null;
        if (at == null) {
          s.unplaced = (s.unplaced ?? 0) + 1;
          continue;
        }
        oldest = oldest == null ? at : Math.min(oldest, at);
        const act = ACTS[Number(r.action)];
        const site = typeof r.provider === 'string' ? r.provider : '';
        if (t - at > KEYS_MS) continue;
        const lang = r.language && typeof r.language === 'object' ? String((r.language as Record<string, unknown>).code2 ?? '') : '';
        const item = String(r.sonarrEpisodeId ?? r.radarrId ?? '');
        const key = createHash('sha1').update(`${kind}|${r.parsed_timestamp}|${r.action}|${item}|${site}|${lang}|${String(r.subs_id ?? '')}`).digest('hex').slice(0, 12);
        if (keys[key] != null) continue;
        keys[key] = at;
        fresh = true;
        if (!act || !site || NOT_A_SITE.has(site)) continue;
        rowOf(s, siteDay(site, at), site)[act]++;
        const got = ((s.got ??= {})[siteDay(site, at)] ??= []);
        if (got.length < GOT_MAX) got.push(`${kind === 'tv' ? 'e' : 'm'}${item}|${String(r.sonarrSeriesId ?? '')}|${site}|${act}|${lang}`);
      }
      pages++;
      if (fresh) newPages++;
      // The history ended, or it reaches back to where it was read before: the whole stretch is read.
      if (rows.length < PAGE) return cover(want);
      if (oldest != null && oldest <= need) return cover(need);
      if (newPages >= NEW_PAGES || pages >= ALL_PAGES) break;
      offset += PAGE;
      rows = await page(offset);
    }
    // Read part of the way: what was reached is read, the rest is a gap until a later round reaches it.
    if (oldest != null && pages > 0) cover(Math.max(oldest, need));
  };

  /** One wanted list a round: the kind read longest ago, once an hour each. A failed read keeps what was read. */
  const readWalk = async (s: Stored, t: number) => {
    const at = (s.walkAt ??= {});
    const kind: 'ep' | 'mv' = (at.ep ?? 0) <= (at.mv ?? 0) ? 'ep' : 'mv';
    if (t - (at[kind] ?? 0) < WALK_EVERY_MS) return;
    const r = await ctx.bazarr().get<{ total?: unknown }>(kind === 'ep' ? '/episodes/wanted?start=0&length=1' : '/movies/wanted?start=0&length=1', READ_MS).catch(() => null);
    const total = r && typeof r === 'object' ? r.total : undefined;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return;
    at[kind] = t;
    const w = ((s.walk ??= {})[utcDay(t)] ??= { at: t });
    w[kind] = total;
    w.at = t;
  };

  /** The rests in the engine's record: each counted once, on the day it was first seen; a limit's day teaches its number. */
  const countRests = (s: Stored, zone: string | null, t: number) => {
    const seen = (s.rests ??= {});
    for (const [site, r] of Object.entries(parseRests(restsFile()))) {
      if (NOT_A_SITE.has(site)) continue;
      const key = `${site}|${r.reason}|${r.local.join(',')}`;
      if (seen[key] == null) {
        seen[key] = t;
        const why = whyOf(r.reason);
        const row = rowOf(s, siteDay(site, t), site);
        const rests = (row.rests ??= { limit: 0, site_error: 0, other: 0 });
        rests[why === 'limit' ? 'limit' : why === 'site_error' ? 'site_error' : 'other']++;
      }
      if (whyOf(r.reason) !== 'limit' || !zone) continue;
      const first = seen[key];
      const day = siteDay(site, first);
      const row = s.rows?.[day]?.[site];
      if (!row || row.ranOut) continue;
      // Learned only while the rest is still ahead (no download from that site since it began) and every download of
      // that day up to its first sighting was read: otherwise the number would be too low.
      const end = zonedToEpoch(r.local, zone);
      if (end == null || end <= t) continue;
      if (s.began == null || s.began > dayStart(day) || uncovered(bothRead(s), dayStart(day), first).length) continue;
      row.ranOut = { at: first, used: used(row) };
    }
    for (const [k, at] of Object.entries(seen)) if (t - at > 3 * DAY) delete seen[k];
  };

  const prune = (s: Stored, t: number) => {
    const oldest = utcDay(t - KEEP_DAYS * DAY);
    for (const d of Object.keys(s.rows ?? {})) if (d < oldest) delete s.rows![d];
    for (const d of Object.keys(s.walk ?? {})) if (d < oldest) delete s.walk![d];
    for (const d of Object.keys(s.got ?? {})) if (d < utcDay(t - (GOT_DAYS - 1) * DAY)) delete s.got![d];
    for (const [k, at] of Object.entries(s.keys ?? {})) if (t - at > KEYS_MS) delete s.keys![k];
    for (const kind of ['tv', 'movie'] as const) if (s.cov?.[kind]) s.cov[kind] = s.cov[kind]!.filter((x) => x[1] > t - (KEEP_DAYS + 1) * DAY);
  };

  const once = async () => {
    // This file is the only writer of the record, and its rounds never overlap: what is read here is still true at the save.
    const s: Stored = ctx.store.get<Stored>(SITE_COUNT_KEY) ?? {};
    const t = now();
    const zone = zoneOf();
    if (!ctx.stopped() && (await ctx.enginesReady())) {
      // The first round counts from the start of yesterday (UTC), as far as its pages reach.
      s.began ??= dayStart(utcDay(t)) - DAY;
      // A clock that is not known places no row: nothing is counted, and the time is not taken as read.
      if (zone) for (const kind of ['tv', 'movie'] as const) await readKind(s, kind, zone, t);
      await readWalk(s, t);
    }
    countRests(s, zone, t);
    prune(s, t);
    ctx.store.set(SITE_COUNT_KEY, s);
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

  /** Three minutes after Core is ready (a minute after the sweep's first), then every five. */
  const start = ({ firstMs = 3 * MIN, everyMs = 5 * MIN } = {}) => {
    const tick = () => void round().catch((err) => (ctx.log ?? (() => {}))(`Subtitle downloads per site: a round failed: ${err instanceof Error ? err.message : err}`));
    const first = setTimeout(tick, firstMs);
    const every = setInterval(tick, everyMs);
    first.unref?.();
    every.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  };

  return { take, round, start };
}

const stored = (state: Get) => state.get<Stored>(SITE_COUNT_KEY) ?? {};

/** A site's counted downloads of the UTC day of `t` (null: none counted), and whether any of that day was not read. */
export function siteUseToday(state: Get, site: string, t: number): { row: DayRow | null; partial: boolean; counting: boolean } {
  const s = stored(state);
  const day = utcDay(t);
  const c = s.began == null ? null : dayCover(s, day, t);
  return { row: s.rows?.[day]?.[site] ?? null, partial: !c || c.all || c.parts.length > 0 || c.upTo != null, counting: s.began != null };
}

/** The lowest number of downloads a site ran out at in the last 7 days (the learned limit), or null. */
export function learnedLimit(state: Get, site: string, t: number): number | null {
  const s = stored(state);
  const ns: number[] = [];
  for (let i = 0; i < 7; i++) {
    const n = s.rows?.[utcDay(t - i * DAY)]?.[site]?.ranOut?.used;
    if (typeof n === 'number' && n > 0) ns.push(n);
  }
  return ns.length ? Math.min(...ns) : null;
}

/** One counted download of a day, item by item (see `got`). */
export interface GotRow {
  key: string;
  series: number | null;
  site: string;
  act: 'auto' | 'hand' | 'upgrade';
  lang: string;
}
/** The downloads counted on the UTC day of `t`, item by item. */
export function downloadsOn(state: Get, t: number): GotRow[] {
  return (stored(state).got?.[utcDay(t)] ?? []).map((x) => {
    const [key, series, site, act, lang] = x.split('|');
    return { key, series: series ? Number(series) : null, site, act: act as GotRow['act'], lang };
  });
}

/** What of a day was not read: whole (`all`), the parts in the middle, and where today's reading stops. */
function dayCover(s: Stored, day: string, t: number) {
  const ds = dayStart(day);
  const from = Math.max(ds, s.began ?? ds);
  const to = Math.min(ds + DAY, t);
  if (to <= from) return { all: false, parts: [] as Span[], upTo: null as number | null };
  const gaps = uncovered(bothRead(s), from, to);
  if (gaps.length === 1 && gaps[0][0] === from && gaps[0][1] === to) return { all: true, parts: [], upTo: null };
  let upTo: number | null = null;
  const last = gaps[gaps.length - 1];
  // Today's last minutes are read at the next round: said only when the reading is a quarter of an hour behind.
  if (last && last[1] === to && to === t) {
    gaps.pop();
    if (t - last[0] > 15 * MIN) upTo = last[0];
  }
  return { all: false, parts: gaps.filter((g) => g[1] - g[0] >= MIN), upTo };
}

const kinds = (r: DayRow) => `${r.hand} by hand, ${r.auto} automatic, ${r.upgrade} ${r.upgrade === 1 ? 'upgrade' : 'upgrades'}`;
const walkWords = (w: { ep?: number; mv?: number }) =>
  w.ep != null && w.mv != null ? `${w.ep} episodes and ${w.mv} films wanted` : w.ep != null ? `${w.ep} episodes wanted (films not read yet)` : `${w.mv} films wanted (episodes not read yet)`;

/** State now's clause on the "Subtitle sites" line: today's downloads per site, and the walk. */
export function siteCountToday(state: Get, t: number): string | null {
  const s = stored(state);
  if (s.began == null) return 'downloads not counted yet';
  const day = utcDay(t);
  const c = dayCover(s, day, t);
  const rows = Object.entries(s.rows?.[day] ?? {}).filter(([, r]) => used(r) > 0);
  const parts = [`downloads today (UTC): ${c.all ? 'not counted (the history could not be read today)' : rows.length ? rows.map(([site, r]) => `${siteName(site)} ${used(r)} (${kinds(r)})`).join(', ') : 'none'}`];
  const w = s.walk?.[day];
  if (w) parts.push(`walk: ${[w.ep != null ? `${w.ep} episodes` : '', w.mv != null ? `${w.mv} films` : ''].filter(Boolean).join(', ')}`);
  if (c.upTo != null) parts.push(`counted up to ${hhmm(c.upTo)} UTC`);
  if (c.parts.length) parts.push(`not counted ${c.parts.map((g) => `${hhmm(g[0])}–${hhmm(g[1])}`).join(', ')} UTC`);
  return parts.join('; ');
}

/** The report's section "Subtitle downloads per site (last 14 days)". */
export function siteCountSection(state: Get, t: number, zone: string | null = readEngineZone()): string {
  const s = stored(state);
  const head = [
    "Days are UTC days. SubDL's own day ends at midnight GMT (the same); OpenSubtitles renews at an hour of its own, not readable here, so its day is taken as UTC; the other sites have no daily limit known.",
    "Downloads from the subtitle engine's history (searches are not in it): by hand, automatic (its own search), upgrades. Rests from its own record, read every 5 minutes (a shorter rest can be missed).",
  ];
  if (s.began == null) return [...head, 'The downloads are not counted yet (the count reads the history a few minutes after Core starts).'].join('\n');
  head.push(`The engine's clock: ${zone ?? 'not known'}. Counting began ${new Date(s.began).toISOString().slice(0, 16).replace('T', ' ')} UTC.${s.unplaced ? ` Rows whose time could not be placed: ${s.unplaced}.` : ''}`);
  const days: string[] = [];
  for (let i = 0; i < SHOWN_DAYS; i++) {
    const d = utcDay(t - i * DAY);
    if (dayStart(d) + DAY <= s.began) break;
    days.push(d);
  }
  const sites = [...new Set(days.flatMap((d) => Object.keys(s.rows?.[d] ?? {})))].sort((a, b) => siteName(a).localeCompare(siteName(b)));
  const out = [...head];
  for (const d of days) {
    const c = dayCover(s, d, t);
    const note = [c.parts.length ? `not counted ${c.parts.map((g) => `${hhmm(g[0])}–${g[1] === dayStart(d) + DAY ? '24:00' : hhmm(g[1])}`).join(', ')} UTC` : '', c.upTo != null ? `counted up to ${hhmm(c.upTo)} UTC` : ''].filter(Boolean);
    const day = s.rows?.[d] ?? {};
    if (c.all && !Object.keys(day).length) out.push(`${d}  all sites: not counted (the engine's history could not be read then)`);
    else if (!sites.length) out.push(`${d}  no downloads, no rests${note.length ? `; ${note.join('; ')}` : ''}`);
    else
      for (const site of sites) {
        const r = day[site] ?? { hand: 0, auto: 0, upgrade: 0 };
        const n = used(r);
        const rests = r.rests ? [r.rests.limit ? `${r.rests.limit} for the daily limit` : '', r.rests.site_error ? `${r.rests.site_error} for a site error` : '', r.rests.other ? `${r.rests.other} for another reason` : ''].filter(Boolean) : [];
        const bits = [`${n} ${n === 1 ? 'download' : 'downloads'} (${kinds(r)})`, rests.length ? `rests: ${rests.join(', ')}` : 'no rest seen'];
        if (r.ranOut) bits.push(`ran out at ${hhmm(r.ranOut.at)} UTC after ${r.ranOut.used}: daily limit ${r.ranOut.used}`);
        if (c.all) bits.push('the history could not be read that day');
        out.push(`${d}  ${siteName(site).padEnd(14)} ${[...bits, ...note].join('; ')}`);
      }
    const w = s.walk?.[d];
    if (w) out.push(`${d}  walk: ${walkWords(w)} (last read ${hhmm(w.at)} UTC)`);
  }
  // The lowest number a site ran out at in the last 7 days: a wrong high guess is put right the next time it runs out.
  const learned: string[] = [];
  for (const site of sites) {
    const ns = days.slice(0, 7).map((d) => s.rows?.[d]?.[site]?.ranOut?.used).filter((x): x is number => typeof x === 'number');
    if (ns.length) learned.push(`${siteName(site)} ${Math.min(...ns)}`);
  }
  out.push(`Learned daily limit (the lowest day a site ran out, last 7 days): ${learned.length ? learned.join(', ') : 'none yet (no site ran out)'}`);
  return out.join('\n');
}
