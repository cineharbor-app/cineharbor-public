import type { QbitClient } from '../engines/qbittorrent.ts';
import type { Secrets } from '../secrets.ts';
import { installed } from './installed.ts';
import { NEUTRAL_NAMES, NO_DUTY, NO_STOP, type CoreWords, type SeedDuty, type SeedMemory, type ShortTime, type Site, type StopDuty, type StopLook, type StopRow, type StoredNames } from './site.ts';

/**
 * The private sites installed in this build: none in the public copy, one in the owner's today, maybe more later. Shared
 * code asks here, never a site's folder. Every helper answers over the whole list, so a caller never assumes there is
 * one site; where it needs one site in particular, it asks for it by id (`siteById`). A test may put made-up sites in
 * their place for a while (`useSitesForTest`).
 */
let current: readonly Site[] = installed;
export const sites = (): readonly Site[] => current;

/** One installed site, by its id (its folder's name); null when this build does not have it. */
export const siteById = (id: string): Site | null => current.find((s) => s.id === id) ?? null;

/**
 * The stored names: the neutral ones, with an installed site's own spelling where it has one. They belong to the install
 * (one stuck record, one move manifest), so no two installed sites may give the same one (`namesClash`, checked by a
 * test): which one came first in the list then does not matter.
 */
export const names = (): StoredNames => Object.assign({ ...NEUTRAL_NAMES }, ...current.map((s) => s.names));

/** The stored names that more than one of these sites gives: must be none. */
export function namesClash(list: readonly Site[] = current): (keyof StoredNames)[] {
  const seen = new Set<string>();
  const clash = new Set<keyof StoredNames>();
  for (const s of list) for (const k of Object.keys(s.names) as (keyof StoredNames)[]) (seen.has(k) ? clash : seen).add(k);
  return [...clash];
}

/**
 * Whether the engines get the small proxy outside the VPN: only when an installed private site asks for it (one that must
 * not be reached through a VPN, and has an account). No site, as in the public copy: never, and nothing to switch on.
 */
export const directProxyWanted = (secrets: Secrets): boolean => current.some((s) => !!s.directProxy?.(secrets));

/**
 * Whether a private site is set up on this Mac (updater/updater.ts, `packages`): true when any installed site says so,
 * null when one could not tell (or did not say), false only when every one said no. No site: false.
 */
export function siteInUse(c: { secrets: Secrets; get: <T>(key: string) => T | null }): boolean | null {
  let unknown = false;
  for (const s of current) {
    let r: boolean | null;
    try {
      r = s.inUse ? s.inUse(c) : null;
    } catch {
      r = null;
    }
    if (r === true) return true;
    if (r !== false) unknown = true;
  }
  return unknown ? null : false;
}

/** For a test: install these made-up sites (none: `[]`) until the returned function is called. */
export function useSitesForTest(list: readonly Site[]): () => void {
  const before = current;
  current = list;
  return () => void (current = before);
}

const isWords = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
/** Words laid over words: every key of `over` replaces the same key of `base`, inside objects key by key (a function is a word). */
function layWords<T>(base: T, over: object | undefined): T {
  if (!over) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) out[k] = isWords(out[k]) && isWords(v) ? layWords(out[k], v) : v;
  return out as T;
}

/**
 * Core's shared words with every installed site's own laid over them, in the list's order (`pick` chooses the table).
 * Read once, when the table's module loads. No site: the shared words themselves.
 */
export function siteWords<T>(shared: T, pick: (w: CoreWords) => object | undefined): T {
  return installed.reduce((words, s) => (s.words ? layWords(words, pick(s.words)) : words), shared);
}

/**
 * The installed sites' names, for words of logs, State now and the report that speak of all of them at once (a record that
 * keeps only "a private site's", as the AV1 count does): one site's name, several joined, or "a private site" with none.
 */
export const sitesLabel = (): string => current.map((s) => s.label).join(' or ') || 'a private site';

/** The installed site a release's or a queue record's indexer belongs to; null: a public one. */
export const siteOfIndexer = (name: string): Site | null => current.find((s) => s.indexer(name)) ?? null;

/**
 * The progress from which dropping a site's download counts against its account: the indexer's own site's when it is
 * known, else the lowest of the installed sites' (the most careful: it may be any of them). No site: never (Infinity).
 */
export function dropFrom(indexer?: string | null): number {
  const own = indexer ? siteOfIndexer(indexer) : null;
  if (own) return own.dropFrom ?? Infinity;
  return Math.min(Infinity, ...current.map((s) => s.dropFrom ?? Infinity));
}

/** A tracker's text or address is an installed site's. */
export const siteTracker = (text: string): boolean => current.some((s) => s.tracker(text));
/** A release's or a queue record's indexer is an installed site's. */
export const siteIndexer = (name: string): boolean => current.some((s) => s.indexer(name));
/** The containers of every installed site's helper programs, by name (none with no site). */
export const helperContainers = (): string[] => current.flatMap((s) => [...(s.helperContainers ?? [])]);
/**
 * Why the private sites' own searching rests now (engines/pause.ts): the words of each site that says it rests, or null
 * when none does. The private sites share one profile in the search program, so one resting site rests it.
 */
export function searchRest(get: <T>(key: string) => T | null, now?: number): string | null {
  const why = current.map((s) => s.searchRest?.(get, now) ?? null).filter((w): w is string => !!w);
  return why.length ? why.join(', ') : null;
}
/** The stored keys of every installed site's own jobs that follow a torrent by its hash (engines/packhold.ts). */
export const siteFollowedKeys = (): string[] => current.flatMap((s) => [...(s.followedKeys ?? [])]);
/** A search engine's indexer definition is an installed site's. */
export const siteDefinition = (def: string): boolean => current.some((s) => s.definition(def));

/**
 * A torrent is an installed site's: true as soon as one site claims it; null when none claims it and one of them could not
 * tell ("could not find out" means "do not": the caller then does nothing it would not do to a site's torrent); false
 * only when every site said no. No site installed: false, and nothing is asked.
 */
export async function fromSite(q: Pick<QbitClient, 'trackers'>, t: { hash: string; tracker?: string | null }): Promise<boolean | null> {
  let unknown = false;
  // The torrent's own tracker list is read once, whoever asks for it: each site would otherwise ask the engine again
  // for the same list (a list that could not be read is the same "could not" for each).
  const lists = new Map<string, ReturnType<QbitClient['trackers']>>();
  const once = current.length > 1 ? ({ trackers: (hash: string, ...rest: unknown[]) => lists.get(hash) ?? (lists.set(hash, (q.trackers as (h: string, ...r: unknown[]) => ReturnType<QbitClient['trackers']>)(hash, ...rest)), lists.get(hash)!) } as Pick<QbitClient, 'trackers'>) : q;
  for (const s of current) {
    const is = await s.fromSite(once, t);
    if (is === true) return true;
    if (is === null) unknown = true;
  }
  return unknown ? null : false;
}

/**
 * What `fromSite` already found out for this torrent, asking nothing: true when a site remembers it as its own;
 * undefined when none does and one has not asked yet; false when every site remembers it as not its own. No site: false.
 */
export function rememberedSite(hash: string): boolean | undefined {
  let unknown = false;
  for (const s of current) {
    const is = s.remembered(hash);
    if (is === true) return true;
    if (is === undefined) unknown = true;
  }
  return unknown ? undefined : false;
}

/**
 * The seeding duty, answered over the installed sites. One site: exactly its own duty (the
 * same object, so its answers are the site's to the byte). None: nothing is owed and nothing followed. Several: a torrent
 * a site claims (by its tracker text, its indexer, or what `fromSite` already found out) gets that site's duty alone;
 * one that no site claims gets the most careful answer of them all (the most still owed, "in part" if any says so, "took
 * nothing" or "sizes seen" only if all say so): not known is owing, never free.
 */
export function duty(): SeedDuty {
  if (current.length === 1) return current[0].duty ?? NO_DUTY;
  if (!current.length) return NO_DUTY;
  // One object for one list of sites: whoever keeps what it was given finds the same one at the next ask.
  let joined = joinedDuties.get(current);
  if (!joined) joinedDuties.set(current, (joined = together(current)));
  return joined;
}
const joinedDuties = new WeakMap<readonly Site[], SeedDuty>();

/**
 * A torrent counted as a private site's by its row alone, where "not known" must be a site's (the low-space stop, a
 * disk's removal): a row a site claims, or one that names no tracker yet. With no site installed no row is a site's.
 */
export const countedAsSite = (t: StopRow): boolean => current.length > 0 && (!t.tracker || duty().row?.(t) === true);

type Claim = { hash?: string; tracker?: string | null; indexer?: string | null };
/** Of two answers, the one that owes more (each read as a list of numbers, the first that differs decides). */
const more = <R>(key: (r: R) => number[]) => (a: R, b: R) => {
  const [x, y] = [key(a), key(b)];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] > x[i] ? b : a;
  return a;
};
const owedKey = (o: { untilRatio: boolean; minutesLeft: number }) => [o.untilRatio ? 1 : 0, o.minutesLeft];

function together(list: readonly Site[]): SeedDuty {
  const all = list.flatMap((s) => (s.duty ? [s.duty] : []));
  const withLine = all.find((d) => d.stateLine);
  /** The duties that judge this torrent: its own site's when one claims it, else every site's. */
  const judges = (t: Claim): SeedDuty[] => {
    const own = list.find((s) => (!!t.tracker && s.tracker(t.tracker)) || (!!t.indexer && s.indexer(t.indexer)) || (!!t.hash && s.remembered(t.hash) === true));
    if (own) return [own.duty ?? NO_DUTY];
    return all.length ? all : [NO_DUTY];
  };
  // The guard's memory is kept under neutral keys: each site's reading of it, laid together.
  const join = (parts: (Record<string, unknown> | null | undefined)[]) => (parts.some(Boolean) ? Object.assign({}, ...parts.filter(Boolean)) : null);
  return {
    memory: (state) => {
      const ms: SeedMemory[] = all.map((d) => d.memory(state));
      return { partial: join(ms.map((m) => m.partial)), guard: join(ms.map((m) => m.guard)) };
    },
    followed: (t, recs) => all.some((d) => d.followed(t, recs)),
    owed: (t, mem) => judges(t).map((d) => d.owed(t, mem)).reduce(more((o) => owedKey(o))),
    duty: (t, mem) => judges(t).map((d) => d.duty(t, mem)).reduce(more((o) => [...owedKey(o), o.minutes])),
    // The longest time and the highest ratio of them all, each on its own: one site's pair, taken whole, would bring
    // its lower ratio (or its shorter time) with it.
    limits: (t) => judges(t).map((d) => d.limits(t)).reduce((a, b) => ({ ...a, minutes: Math.max(a.minutes, b.minutes), ratio: Math.max(a.ratio, b.ratio) })),
    downloadedInPart: (t, mem) => judges(t).some((d) => d.downloadedInPart(t, mem)),
    sizesShown: (t) => judges(t).every((d) => d.sizesShown(t)),
    nothingAtAll: (t) => judges(t).every((d) => d.nothingAtAll(t)),
    // Every site's guard has made its round (each follows its own torrents).
    guardRan: () => all.every((d) => !d.guardRan || d.guardRan()),
    // Removed only when every site that has the rule says "refused" and each duty judging the torrent says it is due.
    ...(all.some((d) => d.notNeeded)
      ? {
          notNeeded: {
            refused: (recs) => all.every((d) => !d.notNeeded || d.notNeeded.refused(recs)),
            due: (t, mem) => judges(t).every((d) => !!d.notNeeded && d.notNeeded.due(t, mem)),
          },
        }
      : {}),
    // A row is a site's when any site says so (each by its own tracker or categories).
    row: (t) => all.some((d) => d.row?.(t) === true),
    ...(all.some((d) => d.stop) ? { stop: (look: StopLook) => stopTogether(all.flatMap((d) => (d.stop ? [d.stop(look)] : []))) } : {}),
    // One guard owns the records (below, `seedGuardsClash`): its line is the line.
    ...(withLine ? { stateLine: (look) => withLine.stateLine!(look) } : {}),
  };
}

/** Of a short break's refusals, the one that wins when two sites refuse: the order one site's own rules test them in. */
const REFUSAL_ORDER = ['checking', 'settling', 'mending', 'unknown', 'site', 'tight'];
/** "Longest wait first", as each site's `owing` sorts its own: one that owes until ratio 1:1 has no end that can be told. */
const longestFirst = (a: { minutesLeft: number; untilRatio?: true }, b: { minutesLeft: number; untilRatio?: true }) => Number(!!b.untilRatio) - Number(!!a.untilRatio) || b.minutesLeft - a.minutesLeft;

/**
 * Stop everything over several sites' rules: the stop waits for a torrent while any site holds it or says it owes (by the
 * most owed of their answers), and a short break is refused when any site refuses it, else kept to the earliest time any
 * site gives: what one site cannot promise, the stop does not promise.
 */
function stopTogether(parts: StopDuty[]): StopDuty {
  if (!parts.length) return NO_STOP;
  const owedRows = <R extends StopRow>(list: R[], memory?: SeedMemory | null, now = Date.now()): R[] => {
    const owed = new Set<R>(parts.flatMap((p) => p.owedRows(list, memory, now)));
    return list.filter((t) => owed.has(t));
  };
  return {
    holdsAsCheck: (t) => parts.some((p) => p.holdsAsCheck(t)),
    packByNameOnly: (t) => parts.some((p) => p.packByNameOnly(t)),
    owedRows,
    owing: (list, memory, now = Date.now()) =>
      owedRows(list, memory, now)
        .flatMap((t) => {
          const said = parts.flatMap((p) => p.owing([t], memory, now));
          return said.length ? [said.reduce((a, b) => (longestFirst(a, b) > 0 ? b : a))] : [];
        })
        .sort(longestFirst),
    startAgainBy: (list, memory, now, files = {}, minH) => {
      const answers: ShortTime[] = parts.map((p) => p.startAgainBy(list, memory, now, files, minH));
      const refusals = answers.filter((a) => 'not' in a).sort((a, b) => REFUSAL_ORDER.indexOf((a as { not: string }).not) - REFUSAL_ORDER.indexOf((b as { not: string }).not));
      if (refusals.length) return refusals[0];
      const times = answers.filter((a): a is { by: number; name?: string } => 'by' in a && a.by !== null);
      return times.length ? times.reduce((a, b) => (b.by < a.by ? b : a)) : { by: null };
    },
  };
}

/**
 * More than one of these sites has a seeding guard: must be none (a test checks the installed list). A guard keeps its
 * records under the neutral stored keys (`seed.guard`, `seed.partial`, `seed.nothingRemoved`, `seed.released`): it reads
 * them at the start of its round and writes them whole at its end, and drops a record it has not seen for a while,
 * whoever's torrent it was. Two guards would write over each other's records. So the keys and the records stay as they
 * are, owned by one guard; a second site's torrents are to be followed by that one guard, run over the list of sites,
 * not by a guard of their own.
 */
export const seedGuardsClash = (list: readonly Site[] = current): boolean => list.filter((s) => s.seedGuard).length > 1;

/**
 * The seeding guard's own records (`seed.guard`, a neutral key): only a private site's torrents ever get one. Found in
 * the state with no site installed, a build made from the wrong tree is running on an install that has a site's
 * torrents, and nothing protects their seeding any more (State now marks it).
 */
export const SITE_DATA_KEY = 'seed.guard';
/** The guard's other record under a neutral key: the downloads a site counts in part. */
const SITE_PARTIAL_KEY = 'seed.partial';
/**
 * The mark a build with a private site leaves on its install at every start (`{ ids, at }`): the site's settings, its
 * account and its torrents are there from then on, whatever the guard has recorded yet.
 */
export const SITES_MARK_KEY = 'sites.installed';

type Stored = { get<T>(key: string): T | null };

/** Leaves the mark of the installed sites (nothing with no site; nothing again while the same sites are installed). */
export function noteSites(state: Stored & { set(key: string, value: unknown): void }, now = Date.now()): void {
  if (!current.length) return;
  const ids = current.map((s) => s.id);
  const had = state.get<{ ids?: unknown }>(SITES_MARK_KEY)?.ids;
  if (Array.isArray(had) && had.length === ids.length && had.every((x, i) => x === ids[i])) return;
  state.set(SITES_MARK_KEY, { ids, at: now });
}

/**
 * Why this build must not start on this install: it has no private site, and a site's data is stored here (the seeding
 * guard's records, or the mark of a build that had a site). With no site every torrent is public to the shared code:
 * the stalled cleaner would delete a site's unfinished downloads, and nothing would keep its torrents seeding. Null:
 * nothing of a site is here (a new install), or this build has a site. Never names a site.
 */
export function siteDataLeft(get: Stored['get']): string | null {
  if (current.length) return null;
  const count = (key: string) => {
    const v = get<Record<string, unknown>>(key);
    return v && typeof v === 'object' ? Object.keys(v).length : 0;
  };
  const found = [
    count(SITE_DATA_KEY) ? `${count(SITE_DATA_KEY)} torrent record(s) of a private site's seeding` : '',
    count(SITE_PARTIAL_KEY) ? `${count(SITE_PARTIAL_KEY)} record(s) of downloads a private site counts in part` : '',
    get(SITES_MARK_KEY) ? 'the mark that a build with a private site ran on this install' : '',
  ].filter(Boolean);
  if (!found.length) return null;
  return `there is no private site in this build, and this install holds a private site's data (${found.join('; ')}): its torrents would not be protected, and its unfinished downloads could be deleted. Install the version that has the site.`;
}
