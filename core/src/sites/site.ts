import type { QbitClient } from '../engines/qbittorrent.ts';
import type { ArrClient } from '../engines/arr.ts';
import type { FreePackAsk } from '../engines/packsfirst.ts';
import type { HealthItem } from '../system/health.ts';
import type { StateLine } from '../system/statenow.ts';
import type { StateStore } from '../discovery/candidates.ts';
import type { Secrets, SecretsStore } from '../secrets.ts';
import type { Settings, SettingsStore } from '../settings.ts';
import type { StackManager } from '../stack/manager.ts';
import type { FastifyInstance } from 'fastify';
import type { SilentEngines } from '../engines/quick.ts';

/**
 * A private site, as the shared code sees it. Shared code never names a site: whatever it needs
 * of one (its identity, its rules, its stored names, its words) it asks the sites installed in this build, through
 * `sites/index.ts`. A build has a list of them: the owner's has one today and may get more; the public copy has none
 * (`sites/none.ts`), and there every question "is it a site's?" answers no and every "what does it still owe?" answers
 * nothing.
 *
 * The interface grows step by step as the site's parts move behind it; a member is added only with its first user.
 */
export interface Site {
  /** Its folder's name (`sites/<id>/`): how shared code asks for one site in particular. Never shown. */
  id: string;
  /** The site's name, for logs, State now and the report. */
  label: string;
  /**
   * The literals already stored or sent that are the site's own (see `StoredNames`): only the ones that differ. They
   * belong to the install rather than to one site, so no two installed sites may give the same one (sites/index.ts).
   */
  names: Partial<StoredNames>;
  // Who a torrent or a release belongs to. Each answers for this site alone; sites/index.ts asks every installed site.
  /** A tracker's text or address is this site's. */
  tracker(text: string): boolean;
  /** A release's or a queue record's indexer is this site's. */
  indexer(name: string): boolean;
  /** A search engine's indexer definition (its `definitionName`) is this site's. */
  definition(def: string): boolean;
  /**
   * A torrent is this site's: by the list's tracker text, else by its own tracker addresses (asked once per torrent and
   * remembered). Null: it cannot be told right now; the caller must then do nothing it would not do to a site's torrent.
   */
  fromSite(q: Pick<QbitClient, 'trackers'>, t: { hash: string; tracker?: string | null }): Promise<boolean | null>;
  /** What `fromSite` already found out for this torrent, asking nothing. Undefined: not asked yet in this run of Core. */
  remembered(hash: string): boolean | undefined;
  // Its timers and helpers, each started by the shared code at the point the site's own were before the split,
  // every installed site in the list's order.
  /** Its timers (index.ts, after the notifier starts); their stop is called where they were stopped. */
  boot?(ctx: SiteCtx): Promise<{ stop(): void }>;
  /**
   * Its timers that hand their work to the pause's switches of the search program (index.ts, right after the pause's own
   * guard starts); their stop is called right after the pause guard's.
   */
  afterPause?(ctx: SiteCtx): Promise<{ stop(): void }>;
  /**
   * Its own searching in the search program rests now (read at once, from what is stored): the pause's one owner of the
   * search switches (engines/pause.ts `quietSearches`) then turns off "look for new releases" and "search by itself" of the
   * private sites' profile (`PRIVATE_PROFILE`), and puts them back once no reason holds. The answer is the words of the
   * pause guard's log line (why it rests), or null when it does not rest.
   */
  searchRest?(get: <T>(key: string) => T | null, now?: number): string | null;
  /**
   * The stored keys of its own jobs that follow a torrent by its hash: a season pack one of them names is that job's, never
   * held from import by engines/packhold.ts.
   */
  followedKeys?: readonly string[];
  /** Its account's name and id as it keeps them, masked wherever the diagnostics report printed them. */
  accountUser?(state: Pick<StateStore, 'get'>): { name?: string | null; id?: string | number | null } | null;
  /**
   * Its helper programs that run in containers of their own (index.ts, around the switch of the engines' host): what the
   * switch waits for and tells at its end, and their start once the switch has carried on.
   */
  helpers?(ctx: SiteCtx): Promise<SiteHelpers>;
  /** Its seeding guard (index.ts, where the guard started before the split): over its own torrents. */
  /**
   * Its own routes (its account, its searches, its helpers' switches), registered by routes/stack.ts where the site's
   * were before the split, so the route table keeps its order.
   */
  routes?(app: FastifyInstance, ctx: SiteRoutesCtx): Promise<void>;
  seedGuard?(ctx: SiteCtx): Promise<{ stop(): void }>;
  /**
   * Its helper programs around the move to a new Mac (system/moveworld.ts): stopped with the engines, and started again by
   * an undo when they are on (with the settings and secrets read at that moment).
   */
  /**
   * The names of the containers its helper programs run in, outside the engines' own project: a Mac that handed over to a
   * new one stops them (system/handedover.ts), and they are not counted as engines.
   */
  helperContainers?: readonly string[];
  move?: { stop(): Promise<unknown>; start(ctx: { settings: SettingsStore; secrets: SecretsStore; log: (m: string) => void }): void };
  // Its settings, its account and its indexer. Its settings' and secrets' keys are declared on the shared interfaces by
  // its folder (they are stored, so they keep their names).
  /** Its settings' defaults, each put after the shared key it names (the stored settings keep their order). */
  settingsDefaults?: readonly { after: keyof Settings; values: Partial<Settings> }[];
  /** Its searches must not go through the VPN: the engines get the small proxy outside it (stack/compose.ts). */
  directProxy?(secrets: Secrets): boolean;
  /**
   * Whether it is set up on this Mac (its login, or its records): such a Mac takes the owner's packages for good
   * (updater/updater.ts, `packages`). null: could not tell.
   */
  inUse?(c: { secrets: Secrets; get: <T>(key: string) => T | null }): boolean | null;
  /** Its indexer in the search engine, set up (or removed) where provisioning sets the indexers up. */
  provision?(p: ArrClient, ctx: SiteProvisionCtx): Promise<void>;
  /** Its freeleech whole-show packs for "Download all missing" (engines/packsfirst.ts); undefined: not asked now. */
  freePacks?(ctx: SiteFreePacksCtx): FreePackAsk | undefined;
  /** The least seeders a free pack of it needs (its swarms are small, but never a dead one). */
  freeMinSeeds?: number;
  /** Its own rule for a release name being about a show (namesakes, year), loaded when asked. */
  packTitle?(): Promise<(name: string, show: string, year?: number) => boolean>;
  /** The progress from which dropping one of its downloads counts against the account (a "hit and run"). */
  dropFrom?: number;
  // What it says, and what is said of it: Core's messages, Home's health, the morning summary, State now, the report.
  /** Its words in Core's own messages, laid over the shared ones (`siteWords` in sites/index.ts). */
  words?: CoreWords;
  /** Its items of the health check (Home, the alerts), with what it could not tell (a part with no answer). */
  health?(d: SiteHealthAsk): Promise<{ items: HealthItem[]; unknown: number }>;
  /** The ids of its health items switched off on purpose (not watched, not shown). */
  healthOff?(settings: Settings): string[];
  /** For tests: its health part forgets what it kept (`forgetHealth`). */
  forgetHealth?(): void;
  /** Its lines of the morning summary on Telegram, in the owner's language. */
  morning?(state: Pick<StateStore, 'get'>, he: boolean): Promise<string[]>;
  /** Its own steps of the diagnostics report, run one by one through the report's `step`. */
  report?(step: ReportStep, d: SiteReportCtx): Promise<void>;
  /** Its seeding guard's step of the report (what it follows), where the guard's step was before the split. */
  seedReport?(step: ReportStep, d: SiteReportCtx): Promise<void>;
  /** Words of the engines' manager's lines that the report may print as they are (its indexer's name). */
  maskWords?: readonly string[];
  /** Its own lines of State now (read at once: from what is stored, nothing asked). */
  stateNow?(d: { now: number; get<T>(key: string): T | null; engines: { phase: string }; holds: string[]; uptimeS?: number }): StateLine[];
  /** Its account is being protected now: seeding is not slowed while somebody watches (system/viewingslow.ts). */
  protectingUpload?(state: Pick<StateStore, 'get'>): boolean;
  /**
   * What a torrent of it owes the site (its seeding duty), answered at once: the shared machines ask it through `duty()`
   * of sites/index.ts. None: its torrents owe nothing.
   */
  duty?: SeedDuty;
}

/**
 * What a seeding guard keeps of the torrents it follows, under neutral stored keys (`seed.partial`, `seed.guard`). The
 * records' shape is the site's own: shared code only hands them back to the duty that read them.
 */
export interface SeedMemory {
  partial?: Record<string, any> | null;
  guard?: Record<string, any> | null;
}

/**
 * A torrent as the seeding duty reads it: qBittorrent's row (sizes in bytes, its seeding time in seconds). `tracker` and
 * `indexer`, when the caller has them, tell which installed site's duty it is (several sites: `duty()`).
 */
export interface DutyRow {
  hash?: string;
  name: string;
  size: number;
  total_size?: number;
  category?: string | null;
  ratio: number;
  seeding_time: number;
  tracker?: string | null;
  indexer?: string | null;
}
/** Sizes of a torrent, and what may tell whose it is. */
export type DutySizes = { hash?: string; size?: number; total_size?: number; tracker?: string | null; indexer?: string | null };

/**
 * A private site's seeding duty: what one of its torrents still owes the site, and what its guard follows. Every answer
 * comes at once, from the row and the guard's memory (nothing is asked of an engine), so a site's entry must hold these in
 * small files of its own that import nothing shared. A member is added with its first user.
 */
export interface SeedDuty {
  /** The guard's memory, read from the stored state (none stored: nothing known). */
  memory(state?: { get<V>(key: string): V | null } | null): SeedMemory;
  /** Its guard follows this torrent (by its row, or by the guard's record of a row that names no tracker). */
  followed(t: { hash: string; tracker?: string; category?: string }, recs?: SeedMemory['guard']): boolean;
  /** What a finished torrent still owes by the site's own rule. `seeded`: the seconds the site has counted. */
  owed(t: DutyRow, mem?: SeedMemory | null): { untilRatio: boolean; minutesLeft: number; seeded: number };
  /** Its whole duty as the guard counts it (the site's hours, or the longer ones the guard keeps), and what is left. */
  duty(t: DutyRow, mem?: SeedMemory | null): { untilRatio: boolean; minutes: number; minutesLeft: number; seeded: number };
  /** The site's limits for a torrent, by its name, size and category (minutes of seeding, and the ratio). */
  limits(t: { name: string; size: number; category?: string | null; tracker?: string | null; indexer?: string | null }): { ratio: number; minutes: number };
  /** Downloaded in part as the site is told (then no hour counts: only the ratio). */
  downloadedInPart(t: DutySizes, mem?: SeedMemory | null): boolean;
  /** Both sizes were seen: only then may words call a download "in part". */
  sizesShown(t: DutySizes): boolean;
  /** A pack that took nothing and got nothing: it owes nothing. */
  nothingAtAll(t: DutySizes & { category?: string; downloaded?: number; uploaded?: number }): boolean;
  /**
   * Its seeded downloads nobody needs, which the stalled cleaner removes (engines/stalled.ts): none, it removes none. Asked
   * only of a torrent the site has claimed by its own trackers (`fromSite`).
   */
  notNeeded?: NotNeededDuty;
  /**
   * Its seeding guard has made a round since CineHarbor started: before that, a torrent a too-short limit stopped carries
   * no start mark, and Stop everything waits for the guard before it counts what is owed. None: nothing to wait for.
   */
  guardRan?(): boolean;
  /**
   * A torrent of the site by its row alone (its tracker text, or one of the categories its guard keeps): one the stop, the
   * disks' duty and the low-space watch count as the site's. None: no row is the site's.
   */
  row?(t: StopRow): boolean;
  /**
   * What Stop everything asks of the site (system/quietall.ts): what is still owed, and by when everything must run again
   * for a short break. Built from what the stop hands in (`StopLook`: its own definitions, kept once in shared code). None:
   * nothing is owed, the stop begins at once (`NO_STOP`).
   */
  stop?(look: StopLook): StopDuty;
  /** Its seeding guard's line of State now, from the guard's own records (none: no line). */
  stateLine?(look: SeedLineLook): StateLine;
}

/**
 * What State now hands a site's seeding line (system/statenow.ts): the moment, the stored state, the engines and their
 * holds, Core's uptime, and the shared parts the line reads (kept once in shared code: a site's leaf imports none).
 */
export interface SeedLineLook {
  now: number;
  get<T>(key: string): T | null;
  engines: { phase: string };
  holds: string[];
  uptimeS?: number;
  /** Starting what a seeding limit stopped is held now (engines/seedhold.ts `seedStartHeld`). */
  startHeld(): boolean;
  /** State now's own: minutes from `t` to `now` (none: 0), and an hour in minutes. */
  minutes(now: number, t?: number | string | null): number;
  HOUR: number;
  /** The stalled cleaner's removal of seeded downloads nobody needs: its stored key, its day, and its short hash. */
  notNeeded: { key: string; giveUpMs: number; shortHash(h: string): string };
}

/**
 * A row of qBittorrent's list as Stop everything reads it (system/quietall.ts `QuietRow`), and the disks' duty and the
 * low-space watch with it.
 */
export type StopRow = {
  hash: string;
  name: string;
  tracker?: string;
  category: string;
  state?: string;
  progress: number;
  ratio: number;
  seeding_time: number;
  ratio_limit: number;
  seeding_time_limit: number;
  total_size?: number;
  size: number;
  /** When it was added and when it finished (unix seconds; qBittorrent keeps both across its restarts and a recheck). */
  added_on?: number;
  completion_on?: number;
  /** Bytes downloaded by this qBittorrent in all (0 for a torrent added with its files already there). */
  downloaded?: number;
  /** The row named a tracker itself (set before a looked-up tracker fills `tracker`). */
  trackerShown?: boolean;
};
/** A file of a torrent as qBittorrent lists it (`name`: its path inside the torrent). */
export type StopFileRow = { name?: string; size?: number };

/**
 * What the short break can promise now: `by` (ms) is when "Start everything again" must be pressed at the latest
 * (`name`, the torrent that sets it; none when the 24 hours do; `by: null`, nothing owed), or why not: `unknown` (a
 * torrent whose window cannot be told), `site` (a seeding torrent whose row named no tracker: its hours may not be
 * the site's), `tight` (less than the hours asked for: `from`, not before then, for a whole torrent; `part` or
 * `downloading` when no time can be told), `settling` (a site's torrent qBittorrent is checking: how much of it is there
 * cannot be told now), `mending` (a site's torrent completing a missing part: the ordinary stop waits for it), `checking`
 * (before the seeding guard's first round, or a list not whole yet). A page from before reads `mending` as `unknown`.
 */
export type ShortTime =
  | { by: number | null; name?: string }
  | { not: 'unknown' | 'site' | 'settling' | 'mending'; name?: string }
  | { not: 'tight'; name: string; from?: number; part?: true; downloading?: true }
  | { not: 'checking' };

/**
 * What Stop everything hands a site's `stop`: its own definitions, kept once in system/quietall.ts and engines/pause.ts
 * (a site's leaf imports no shared module), so the site's rules use exactly these. `settling`
 * and `mending` are the pause's (what the pause leaves alone is what the wait waits for); the patterns and numbers are the
 * stop's and the short break's.
 */
export interface StopLook {
  settling(t: { state?: string }): boolean;
  mending(t: { state?: string; progress: number; completion_on?: number }): boolean;
  NOT_SEEDING: RegExp;
  STARTABLE: RegExp;
  SHORT_MARGIN_H: number;
  SHORT_MAX_H: number;
  SHORT_OFFER_MIN_H: number;
  READDED_SHARE: number;
  HOUR_MS: number;
}

/** A site's rules as Stop everything asks them (the functions system/quietall.ts exports under the same names). */
export interface StopDuty {
  /** A torrent of the site the ordinary wait holds for: being checked, loaded, moved or allocated, or mending itself. */
  holdsAsCheck(t: StopRow): boolean;
  /** The rows of the site's torrents still owing seeding: the ones the ordinary wait and the short break count. */
  owedRows<R extends StopRow>(list: R[], memory?: SeedMemory | null, now?: number): R[];
  /** The same, as the card shows them: the longest wait first. */
  owing(list: StopRow[], memory?: SeedMemory | null, now?: number): { name: string; minutesLeft: number; untilRatio?: true }[];
  /** A pack name not sure by its category or size: its file list decides (read by the caller). */
  packByNameOnly(t: StopRow): boolean;
  /** By when everything must run again if everything stops now (see `ShortTime`). */
  startAgainBy(list: StopRow[], memory: SeedMemory | null | undefined, now: number, files?: Record<string, StopFileRow[] | null | undefined>, minH?: number): ShortTime;
}

/** No site's rules at the stop: nothing is held for, nothing owed, and a short break has nothing to keep (`by: null`). */
export const NO_STOP: StopDuty = {
  holdsAsCheck: () => false,
  owedRows: () => [],
  owing: () => [],
  packByNameOnly: () => false,
  startAgainBy: () => ({ by: null }),
};

/** What the stalled cleaner asks a site's duty before it removes a seeded download the engine will not import. */
export interface NotNeededDuty {
  /** Every queue record of the download waits on an import the engine refuses only because the library's file is as good. */
  refused(recs: { status?: string; trackedDownloadState?: string; statusMessages?: { messages?: string[] }[] }[]): boolean;
  /** It has seeded what the site is owed, as its guard knows it (no record: could not find out, so no). */
  due(t: { hash: string; progress: number; ratio: number; seeding_time: number; size?: number; total_size?: number }, mem: SeedMemory): boolean;
}

/** No seeding duty: nothing owed, nothing followed (the public copy, and a site that has no duty). */
/** The search program's profile of the private sites (made by engines/provision.ts; the public sites share another). */
export const PRIVATE_PROFILE = 'CineHarbor (private)';

export const NO_DUTY: SeedDuty = {
  memory: () => ({}),
  followed: () => false,
  owed: () => ({ untilRatio: false, minutesLeft: 0, seeded: 0 }),
  duty: () => ({ untilRatio: false, minutes: 0, minutesLeft: 0, seeded: 0 }),
  limits: () => ({ ratio: 0, minutes: 0 }),
  downloadedInPart: () => false,
  sizesShown: () => false,
  nothingAtAll: () => false,
};

/** One step of the diagnostics report: its title, and what it says (a time limit of its own when given). */
export type ReportStep = (title: string, fn: () => Promise<unknown> | unknown, limitMs?: number) => Promise<void>;

/** What the engines' routes give a site's own routes. */
export interface SiteRoutesCtx {
  stack: StackManager;
  secrets: SecretsStore;
  settings: SettingsStore;
  state?: StateStore;
  /** The page's quick asks of the engines (engines/quick.ts): a silent engine is asked once, not by every look. */
  ask: SilentEngines;
}

/** What the diagnostics report gives a site. */
export interface SiteReportCtx {
  secrets: SecretsStore;
  state?: StateStore;
  stack: StackManager;
}

/** What the health check gives a site. */
export interface SiteHealthAsk {
  secrets: Secrets;
  settings: Settings;
  state: StateStore;
  /** A page's build: the site's own slow check is waited for `waitMs` at most, and goes on by itself. */
  page: boolean;
  waitMs: number;
  /** How old its last check of the sign-in may be (tests). */
  cookieMaxAgeMs?: number;
  /** The check of the sign-in (Home's, unless a test gives another). */
  checkCookie?(cookie: string): Promise<{ direct: boolean | null }>;
}

/** One alert of the health round (system/health.ts): after how many minutes it is sent, in each language, and its "back". */
export interface AlertWords {
  afterMin: number;
  he: string;
  heOk: string;
  en: string;
  enOk: string;
}

/**
 * A site's words in Core's own messages: the Telegram messages' table and the short break's reasons (notify/notifier.ts),
 * and the health round's alerts (system/health.ts). Only the keys it adds or says its own way.
 */
export interface CoreWords {
  notifier?: { he?: object; en?: object };
  notStartedWhy?: { he?: Record<string, string>; en?: Record<string, string> };
  alerts?: Record<string, AlertWords>;
  /** Its own kinds of fixes in the morning summary's "fixed automatically" (Hebrew, English). */
  fixes?: Record<string, [string, string]>;
}

/** What provisioning gives a site for its indexer: its account as read when the engines' start began. */
export interface SiteProvisionCtx {
  secrets: Partial<Secrets>;
  settings: Partial<Settings>;
  vpn: boolean;
  /** The search engine's app profile for private sites (no minimum of seeders). */
  privateProfileId: number;
  /** The indexer definitions this search engine has. */
  available: Set<string>;
  log(m: string): void;
}

/** What the server gives a site for its freeleech packs. */
export interface SiteFreePacksCtx {
  stack: StackManager;
  state: StateStore;
  secrets: SecretsStore;
  settings: SettingsStore;
  log(m: string): void;
}

/** What index.ts gives a site for its timers and helpers. */
export interface SiteCtx {
  stack: StackManager;
  settings: SettingsStore;
  secrets: SecretsStore;
  state: StateStore;
  /** A Telegram message, sent in the background (a failure is dropped). */
  notify(text: string): void;
  /** Core's log. */
  log(m: string): void;
  /** Core's log, counting the line as a thing fixed by itself (index.ts `fixLog`). */
  fixLog(m: string): void;
}

/** A site's helper programs, as the switch of the engines' host and index.ts see them. */
export interface SiteHelpers {
  /** The switch has ended, whatever its outcome: start them again on the chosen host when they are on. */
  hostSwitchEnded(): void;
  /** Settled (none half started or half stopped): the switch waits for this, within its own limit. */
  hostSwitchSettled(): Promise<void>;
  /** Made and started at Core's start, after the switch has carried on from its saved phase. */
  start(): Promise<void>;
}

/**
 * Names of fields and values that CineHarbor stores or sends, which an installed site may spell its own way. Renaming a
 * stored name would need a migration, and a version that fails to start is rolled back to the one before, which must
 * still find its data: so the shared code uses the neutral word in TypeScript and reads and writes the literal the
 * installed site gives (`names()` in sites/index.ts).
 */
export interface StoredNames {
  /** A fake release's record phase for a private site's download, left to the owner (`fakes.removed`). */
  fakePhase: string;
  /** Where an AV1 download came from (`av1.grabs`): a private site's. */
  av1Site: string;
  /** The stuck record's list of old downloads that must never be removed (a private site's). */
  stuckOlds: string;
  /** The step of a bring-from search that asked a private site for a free pack (`bring.searches`). */
  freeStep: string;
  /** Move all: a duplicate that is a private site's download (`moveAll` duplicates). */
  moveDup: string;
  /** Move to a new Mac: the manifest's list of a private site's torrents (read by another version of Core). */
  manifestList: string;
  /** Move to a new Mac: the check code for one of them missing, and its count (`move.after`). */
  missingCode: string;
  missingCount: string;
  /** The stalled cleaner's word for a seeded download it kept because it is not a private site's (`seed.notNeeded` `done[].why`). */
  notNeededWhy: string;
  /** Library size: the group of a private site's downloads that must keep seeding (`shrink.analyses`, the page reads it). */
  shrinkSeeding: string;
  /** "Already in the library": why a download was kept, a private site's (`stuck` `dupDone[].why`). */
  dupWhy: string;
  /** The disk erase's refusal for a private site's downloads saved on the disk (`disks.erase`, its log; the page's words read it). */
  eraseCode: string;
  /** That refusal's count of them, its key in the refusal's data. */
  eraseCount: string;
  /** Move to a new Mac: the mark that the preparation stopped the sites' helper programs (`move.prepare`). */
  helperStopped: string;
}

/** The neutral names: the public copy's, and any name the installed site leaves as it is. */
export const NEUTRAL_NAMES: StoredNames = {
  fakePhase: 'private',
  av1Site: 'private',
  stuckOlds: 'privateOlds',
  freeStep: 'privateFree',
  moveDup: 'private',
  manifestList: 'private',
  missingCode: 'private_missing',
  missingCount: 'privateMissing',
  notNeededWhy: 'notPrivate',
  shrinkSeeding: 'privateSeeding',
  dupWhy: 'private',
  eraseCode: 'erase_used_by_private',
  eraseCount: 'private',
  helperStopped: 'helperStopped',
};
