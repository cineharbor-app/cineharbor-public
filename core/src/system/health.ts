import type { AlertWords } from '../sites/site.ts';
import { sites, siteWords } from '../sites/index.ts';
import { QUICK_MS, type SilentEngines } from '../engines/quick.ts';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { SecretsStore } from '../secrets.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { freeBytes } from './space.ts';
import { volumeMounted } from './disks.ts';
import { PORT_FORWARDING_PROVIDERS } from '../stack/compose.ts';
import { downloadsStopped } from './statenow.ts';
import { macNetwork, networkItem, type MacNetwork } from './macnetwork.ts';
import { hostSilence, type HostSaid } from './hostsilent.ts';
import { diskLog } from './disklog.ts';
import { hostRestart, KEY as RESTART_KEY, restartItem, type Restart } from '../stack/hostrestart.ts';
import { hostSwitch, type LeaveState } from '../stack/hostswitch.ts';
import { chosenHostId, HOSTS } from '../stack/hosts.ts';
import { isEngineCategory } from '../engines/categories.ts';

/**
 * One place that says whether everything works: VPN and open port, engines, private site sessions and helpers,
 * stuck downloads, failing torrent sites, disk space, seeding copies. Shown on Home and used for
 * Telegram alerts. Each item has an id (stable), a level and parameters for the UI text.
 */

export type Level = 'ok' | 'info' | 'warn' | 'error';
export interface HealthItem {
  id: string;
  level: Level;
  params?: Record<string, string | number>;
}

let cache: { at: number; items: HealthItem[] } | null = null;
/** The VPN's answer that came after a page's look had given up on it, and when (see buildHealth). */
let lateVpn: { at: number; v: Awaited<ReturnType<StackManager['vpnStatus']>> } | null = null;
const LATE_VPN_MS = 2 * 60_000;
/** A private site's check of its sign-in (the site's own health part keeps its answers and its one flight). */
type CookieCheck = (cookie: string) => Promise<{ direct: boolean | null }>;
/** The page's build that is out now: the looks that come meanwhile get its answer (see buildHealth). */
let pageFlight: Promise<HealthItem[]> | null = null;
/** Counts the changes that make an answer built before them stale (a site's helper switched off): such a build is not kept. */
let changes = 0;
/**
 * A site's item was switched off on purpose (a helper program of its own). At once: the kept answer is dropped (Home showed it
 * as disconnected when it was off), and the alerts stop watching it, with no "connected again" message (State now
 * said it was watched for hours). Whatever was built or begun before the switch is put right where it is read
 * (`buildHealth`, `runHealthAlerts`, which ask the sites' `healthOff`).
 */
export function itemSwitchedOff(state: StateStore, item: string): void {
  cache = null;
  changes++;
  const since = { ...(state.get<Record<string, number>>('health.badSince') ?? {}) };
  delete since[item];
  state.set('health.badSince', since);
  state.set('health.alerted', (state.get<string[]>('health.alerted') ?? []).filter((id) => id !== item));
}
/** What the installed private sites switched off on purpose (a site's helper program that is off): not watched, not shown. */
const switchedOff = (settings: SettingsStore): string[] => {
  const s = settings.get();
  return sites().flatMap((site) => site.healthOff?.(s) ?? []);
};

/** For tests: the check starts from nothing kept. */
export function forgetHealth(): void {
  cache = null;
  lateVpn = null;
  for (const site of sites()) site.forgetHealth?.();
}

const GiB = 1024 ** 3;
const NETWORK_AFTER_S = 120;

/**
 * What the daily Telegram summary counts as needing attention: warnings and errors, without how the Mac is connected
 * (the item `network` is Home's only, in this round nothing of it goes to Telegram).
 */
export const telegramProblems = (items: HealthItem[]) => items.filter((i) => (i.level === 'warn' || i.level === 'error') && i.id !== 'network');

/** How long after the manager's own "up" ended a download program that is not up yet counts as still coming up. */
export const START_GRACE_MS = 5 * 60_000;

/** What the engines' line reads of the manager's status (`StackManager.status`). */
export interface EnginesSaid {
  phase: string;
  error?: string | null;
  diskUnnoted?: boolean;
  containers?: { service: string; state: string }[];
  applying?: boolean;
  startingOne?: boolean;
  upAt?: number | null;
  retryAt?: number | null;
}

/**
 * The manager itself is bringing the engines up right now, so an engine that is not up is not "stopped": a start is
 * anywhere on its way, or (phase `ready`) a start runs, one engine is being restarted or started, or the manager's own
 * "up" ended less than five minutes ago, or (phase `error`) a start runs, or the try that follows a failed start by
 * itself is due (a try a minute overdue did not come). Home's health line and Home's list of downloads both go by it.
 */
export function comingUp(st: EnginesSaid, now = Date.now()): boolean {
  if (st.phase === 'ready') return !!st.applying || !!st.startingOne || (st.upAt != null && now - st.upAt < START_GRACE_MS);
  if (st.phase === 'error') {
    // A start that waits for a library disk has its own lines, also while its check runs again.
    if (/^library_disk_/.test(st.error ?? '')) return false;
    // From the moment the try begins: the phase stays `error` until the start has asked docker and looked at the
    // disks (seconds, more on a Mac short of breath), and Home said the red line again for exactly that long.
    return !!st.applying || (st.retryAt != null && now < st.retryAt + 60_000);
  }
  return true;
}

/**
 * The engines' line. Starting/configuring after an update or restart is normal for a few minutes: not a problem.
 * When the start waits for a library disk (missing, another disk at its place, or one that cannot be told), its
 * case goes with it (`disk`): Home then points to the Download engines card instead of advising a restart, which
 * cannot help.
 *
 * A start in progress is never read as "stopped" (on Nov 16 Home said in red "not running, restart the engines"
 * three minutes into an update's own start, which was ready by itself two minutes later). In progress means that
 * the manager itself is at it: a start runs, it restarts or starts the download program right now, its own "up"
 * ended less than five minutes ago, or the try that follows a failed start by itself is due. A real stop is never
 * hidden: once none of these holds, the line is the red one again.
 */
export function enginesItem(st: EnginesSaid, now = Date.now()): HealthItem {
  if (st.phase === 'ready') {
    if (!downloadsStopped(st.containers)) return { id: 'engines', level: 'ok' };
    // Ready, but the download program is stopped (a restart that never finished): not "everything works".
    return comingUp(st, now) ? { id: 'engines', level: 'info', params: { phase: 'starting' } } : { id: 'engines', level: 'error', params: { phase: 'ready' } };
  }
  const found = st.phase === 'error' ? /^(library_disk_(?:missing|changed|unknown))\b/.exec(st.error ?? '')?.[1] : undefined;
  // No id on file and a copy mounted too: a wait that only the owner ends (he says which disk is the library's).
  const disk = found === 'library_disk_unknown' && st.diskUnnoted ? 'library_disk_unnoted' : found;
  // The start failed and the manager tries it again by itself within two minutes: on its way, and "restart the
  // engines" would only do the same. A try that is a minute overdue did not come: nothing is starting them.
  if (st.phase === 'error' && !disk && comingUp(st, now)) return { id: 'engines', level: 'info', params: { phase: 'retrying' } };
  // A disk that is not connected: its name too (as the start's error says it), so Home says which one.
  const name = disk === 'library_disk_missing' ? /^library_disk_missing: (.+)$/.exec(st.error ?? '')?.[1] : undefined;
  return { id: 'engines', level: st.phase === 'error' ? 'error' : 'info', params: { phase: st.phase, ...(disk ? { disk } : {}), ...(name ? { name } : {}) } };
}

/**
 * `page`: given only by the route Home reads (GET /api/health/summary). Its questions then go through the page's
 * quick path (engines/quick.ts): an engine that is silent is not waited on, its part is left out, and one line
 * (`notKnown`, which the route takes out of the list and sends as a header) says a part of the check got no answer.
 * Anybody else (the Telegram alerts) asks as before.
 */
/**
 * Home's disk line: free space on the main disk (downloads land there). `disks` is sent only when the library sits
 * on more than one disk, so the line can say "the main disk"; with one disk the item is as it always was.
 * No line while the main disk is not connected.
 */
export function diskItem(s: { libraryRoot?: string | null; libraryDisks?: unknown[] }, free: (p: string) => number | null = freeBytes, mounted: (p: string) => boolean = volumeMounted): HealthItem | null {
  if (!s.libraryRoot) return null;
  // A main disk that is away has no figure: its path is then a folder on the Mac's own disk, and the engines' line
  // already says the library disk is not connected.
  let f: number | null = null;
  try {
    f = mounted(s.libraryRoot) ? free(s.libraryRoot) : null;
  } catch {
    f = null;
  }
  if (f == null) return null;
  const disks = 1 + (Array.isArray(s.libraryDisks) ? s.libraryDisks.length : 0);
  return { id: 'disk', level: f < 200 * GiB ? 'warn' : 'ok', params: { gb: Math.round(f / GiB), ...(disks > 1 ? { disks } : {}) } };
}

type HealthParts = {
  stack: StackManager;
  settings: SettingsStore;
  secrets: SecretsStore;
  state: StateStore;
  page?: SilentEngines;
  network?: Pick<MacNetwork, 'look'>;
  uptimeS?: () => number;
  /** For tests: what the restart of the engines' host would say (`HostRestart.prospect`); not given: the one Core runs. */
  restart?: string | null;
  /** "The engines' host does not answer" (system/hostsilent.ts); not given: the one Core runs. */
  host?: { said: () => HostSaid };
  /** For tests: where a Mac still on OrbStack stands (stack/hostswitch.ts `leaving`); not given: the one Core runs. */
  leave?: LeaveState | null;
  /** For tests: a private site's check of its sign-in (not given: the site's own), and how long a page's build waits for it. */
  checkCookie?: CookieCheck;
  cookieWaitMs?: number;
  /** For tests: how old the last check of the cookie may be before a new one is made (half an hour). */
  cookieMaxAgeMs?: number;
  /** For tests: the lines of the two certain disk signs; not given: the watch Core runs (system/disklog.ts). */
  signs?: (now: number) => HealthItem[];
};

/**
 * A page's build is one flight: Home on two devices, or a look that comes while one is still out, gets the same
 * answer instead of asking everything again beside it. Anybody else (the alerts) builds by itself, as before.
 */
export async function buildHealth(d: HealthParts, maxAgeMs = 60_000): Promise<HealthItem[]> {
  const items = await kept(d, maxAgeMs);
  // Read when the answer goes out: a check that began while a site's helper was on says nothing of it once it is off.
  const off = switchedOff(d.settings);
  const out = items.some((i) => off.includes(i.id)) ? items.filter((i) => !off.includes(i.id)) : items;
  // A new list only when there is a sign: the looks that share one build keep getting that very answer.
  const signs = diskSigns(d);
  return signs.length ? [...out, ...signs] : out;
}

/**
 * The two certain disk signs (system/disksigns.ts): read fresh from Core's own table with every answer, never kept with
 * it (an "I saw it" takes the line away at the next look). Left out in Core's first two minutes, like the network's
 * item: a page of the version before does not know it and would print its raw name. No watch (not a Mac, a test): none.
 */
function diskSigns(d: Pick<HealthParts, 'uptimeS' | 'signs'>): HealthItem[] {
  if ((d.uptimeS ?? process.uptime)() < NETWORK_AFTER_S) return [];
  try {
    return (d.signs ?? ((now: number) => diskLog.instance?.signItems(now) ?? []))(Date.now());
  } catch {
    return [];
  }
}

/** Where the move off OrbStack stands, from the switch Core runs (none: not a Mac, not on OrbStack, or not known). */
function leaveNow(): LeaveState | null {
  try {
    return hostSwitch.instance?.leaving() ?? null;
  } catch {
    return null;
  }
}

/**
 * Home's line for a Mac still on OrbStack (10 December 2026: CineHarbor no longer supports it). A warning when only its
 * owner can help: Docker Desktop is not on the Mac (`install`), not yet opened there (`open`: its terms), a try went
 * back (`back`: open Docker Desktop for the next), OrbStack runs other things the move would stop (`approve`: a tap),
 * two tries went back (`stopped`: open Docker Desktop, then a tap), a failed move left the engines stopped (`held`: quit
 * Docker Desktop or restart the Mac), or OrbStack is gone and Docker Desktop waits (`terms`: accept its terms on the
 * Mac). Else a note: the move waits for a good moment, or is on its way. The programs' names come from Core (the
 * screen's words name none).
 */
export function leaveItem(l: LeaveState | null): HealthItem | null {
  if (!l) return null;
  const owners = l.state === 'approve' || l.state === 'stopped' || l.state === 'held' || l.state === 'terms';
  const back = !!l.last && !owners && l.state !== 'moving';
  // Docker Desktop installed and never known ready: its owner opens it once (its terms), then the move begins.
  const state = l.state === 'due' ? 'waiting' : l.state === 'waiting' && l.why === 'not_open' ? 'open' : l.state;
  return {
    id: 'hostMove',
    level: state === 'install' || state === 'open' || owners || back ? 'warn' : 'info',
    params: { state, ...(back ? { back: 1 } : {}), from: HOSTS.orbstack.name, to: HOSTS['docker-desktop'].name },
  };
}

/** Whether the engines' host does not answer right now (read from memory; nobody is asked). */
const hostSaid = (d: Pick<HealthParts, 'host'>): HostSaid => (d.host ?? hostSilence.instance)?.said() ?? { state: 'unsaid' };

function kept(d: HealthParts, maxAgeMs: number): Promise<HealthItem[]> {
  // The engines' host does not answer: said at once (not after the kept answer runs out), and built without asking
  // the engines anything, so there is nothing to share or to wait for.
  if (hostSaid(d).state === 'silent') return build(d);
  if (cache && Date.now() - cache.at < maxAgeMs) return Promise.resolve(cache.items);
  if (!d.page) return build(d);
  if (pageFlight) return pageFlight;
  const p = build(d).finally(() => {
    if (pageFlight === p) pageFlight = null;
  });
  pageFlight = p;
  return p;
}

async function build(d: HealthParts): Promise<HealthItem[]> {
  const began = changes;
  const items: HealthItem[] = [];
  const s = d.settings.get();
  const sec = d.secrets.get();
  // Parts that got no answer just now (a page's build only): never read as "down" or as "none".
  let unknown = 0;
  // The engines' host does not answer (system/hostsilent.ts): one line says so in place of the engines' other lines.
  // Nothing is asked of docker, the VPN's container or an engine for this check (each question would wait out its
  // limit on a Mac that is already short of breath), and what they would have said is "not known", the quiet note:
  // never "the VPN is down". A page in the first two minutes after Core starts gets the note only: a page of the
  // version before, still open while the update installs, does not know the line and would print it wrong.
  const hostSilent = hostSaid(d).state === 'silent';
  // A page's build takes a view of docker from the last minute at once (`statusSoon`: on Nov 19 every build waited its
  // five seconds on docker). The alerts read the status itself.
  const pageStatus = () => ((d.stack as Partial<StackManager>).statusSoon ? d.stack.statusSoon() : d.stack.status());
  const st = hostSilent ? null : d.page ? await d.page.known('host', pageStatus) : await d.stack.status();

  // Engines
  // Starting/configuring after an update or restart is normal for a few minutes: not a problem.
  if (hostSilent && !(d.page && (d.uptimeS ?? process.uptime)() < NETWORK_AFTER_S)) {
    // Whether Core restarts it by itself, and if not why (stack/hostrestart.ts): the line promises only what comes.
    const restart = d.restart !== undefined ? d.restart : hostRestart.instance?.prospect();
    items.push({ id: 'engines', level: 'warn', params: { host: 'silent', ...(restart ? { restart } : {}), ...(restart === 'cap' ? { name: HOSTS[chosenHostId()].name } : {}) } });
  } else if (st) items.push(enginesItem(st));
  if (!st) unknown++;
  // The engines' host restarted by Core (stack/hostrestart.ts): on its way, back, failed, or not tried again by itself.
  // From the store and memory; nobody is asked. Left out in the first two minutes after Core starts, like the network's
  // item: a page of the version before does not know it and would print its raw name.
  if ((d.uptimeS ?? process.uptime)() >= NETWORK_AFTER_S) {
    const restart = restartItem(((x) => (Array.isArray(x) ? x : []))(d.state.get<Restart[]>(RESTART_KEY)), hostSaid(d), Date.now());
    if (restart) items.push(restart);
    // A Mac whose engines still run on OrbStack (stack/hostswitch.ts): where its move to Docker Desktop stands.
    const leave = leaveItem(d.leave !== undefined ? d.leave : leaveNow());
    if (leave) items.push(leave);
  }

  // For a page the three questions go out side by side (the VPN's container and the download program were silent
  // together on Nov 15: one limit, not one after another). Anybody else asks one after another, as before.
  const page = st?.phase === 'ready' ? d.page : undefined;
  type Vpn = Awaited<ReturnType<StackManager['vpnStatus']>>;
  const vpnAsked = page && s.vpn.provider !== 'none' ? page.known<Vpn>('vpn', () => d.stack.vpnStatus(), (v) => (lateVpn = { at: Date.now(), v })) : null;
  const listAsked = page ? page.known('downloads', (ms) => d.stack.engines().qbit.torrents(ms)) : null;
  const prowlarr = () => d.stack.engines().prowlarr;
  const sitesAsked = page
    ? Promise.all([
        page.quick('search', (ms) => prowlarr().get<{ id: number; name: string; enable: boolean }[]>('/indexer', ms)).catch(() => []),
        page.quick('search', (ms) => prowlarr().get<{ indexerId: number; disabledTill?: string }[]>('/indexerstatus', ms)).catch(() => []),
      ])
    : null;

  // VPN + open port
  if (s.vpn.provider === 'none') items.push({ id: 'vpn', level: 'warn', params: { state: 'none' } });
  else if (st?.phase === 'ready') {
    let v: Vpn | null;
    if (vpnAsked) {
      v = await vpnAsked;
      // The VPN's look is slow exactly when the VPN is down (it double-checks from inside the container). Its
      // answer that came after the page's limit is the answer for the next looks, for two minutes (Home asks once
      // a minute): without it Home could never say "the VPN is down". "Not known" is said only until then.
      if (v) lateVpn = null;
      else if (lateVpn && Date.now() - lateVpn.at < LATE_VPN_MS) v = lateVpn.v;
    } else v = await d.stack.vpnStatus().catch(() => null);
    // Not known (no answer, or docker said nothing about the container): said as not known, never as "down" (rule 6).
    if (!v || v.notKnown) unknown++;
    else if (!v.connected) items.push({ id: 'vpn', level: 'error', params: { state: 'down' } });
    else {
      items.push({ id: 'vpn', level: 'ok', params: { country: v.country ?? '' } });
      const pf = s.vpn.provider === 'other' && PORT_FORWARDING_PROVIDERS.has(s.vpn.otherProvider ?? '');
      // A port that could not be read (undefined) says nothing: no warning on a failed read (rule 6).
      if (pf && v.forwardedPort !== undefined) items.push(v.forwardedPort ? { id: 'port', level: 'ok', params: { port: v.forwardedPort } } : { id: 'port', level: 'warn' });
      else if (!pf) items.push({ id: 'port', level: 'info', params: { state: 'unsupported' } });
    }
    if (v?.hostVpn) items.push({ id: 'hostVpn', level: 'warn' });
  }

  // Downloads: stuck ones, seeding copies on disk
  if (st?.phase === 'ready') {
    type T = { state: string; category: string; progress: number; total_size?: number; size: number };
    const read = listAsked ? await listAsked : await d.stack.engines().qbit.torrents().catch(() => []);
    if (!read) unknown++;
    const list = (read ?? []) as unknown as T[];
    const stuck = list.filter((t) => t.state === 'stalledDL' || t.state === 'metaDL').length;
    if (stuck >= 5) items.push({ id: 'stuck', level: 'info', params: { n: stuck } });
    const seedingCopies = list.filter((t) => t.progress >= 1 && (isEngineCategory(t.category) || t.category.startsWith('cineharbor-')));
    const bytes = seedingCopies.reduce((a, t) => a + (t.total_size ?? t.size), 0);
    if (bytes > 1 * GiB) items.push({ id: 'seedingCopies', level: 'info', params: { gb: Math.round(bytes / GiB), n: seedingCopies.length } });

    // Torrent sites that keep failing
    const p = prowlarr();
    const [idx, status] = sitesAsked
      ? await sitesAsked
      : await Promise.all([p.get<{ id: number; name: string; enable: boolean }[]>('/indexer').catch(() => []), p.get<{ indexerId: number; disabledTill?: string }[]>('/indexerstatus').catch(() => [])]);
    if (page?.silent('search')) unknown++;
    const failing = idx.filter((i) => i.enable && status.some((x) => x.indexerId === i.id && x.disabledTill && Date.parse(x.disabledTill) > Date.now()));
    if (failing.length) items.push({ id: 'indexers', level: 'info', params: { names: failing.map((f) => f.name).join(', '), n: failing.length } });
    const auto = d.state.get<string[]>('indexers.autoDisabled') ?? [];
    if (auto.length) items.push({ id: 'indexersOff', level: 'info', params: { names: auto.join(', ') } });
  }

  if (d.state.get<{ at: string }>('downloads.paused')?.at) items.push({ id: 'paused', level: 'info' });

  // How the Mac itself is connected: from memory, never waited for (asked in the background once in five minutes).
  // No reading (not a Mac, a tool that failed, the first look after a start) is no item. Not among the alerts.
  // Left out for the first two minutes after Core starts: a page of the version before, still open while the update
  // installs, does not know this item and would print its raw name; it loads the new page within those minutes.
  const net = (d.uptimeS ?? process.uptime)() < NETWORK_AFTER_S ? null : (d.network ?? macNetwork).look();
  const netItem = net ? networkItem(net) : null;
  if (netItem) items.push(netItem);

  // Disk
  const disk = diskItem(s);
  if (disk) items.push(disk);

  // Each installed private site's own items (its account, its ratio, its helpers), here where the site's were before the
  // split: what it could not tell counts as a part that got no answer.
  for (const site of sites()) {
    if (!site.health) continue;
    const part = await site.health({ secrets: sec, settings: s, state: d.state, page: !!d.page, waitMs: d.cookieWaitMs ?? QUICK_MS, cookieMaxAgeMs: d.cookieMaxAgeMs, ...(d.checkCookie ? { checkCookie: d.checkCookie } : {}) });
    items.push(...part.items);
    unknown += part.unknown;
  }

  // A check with a part missing is said so, and not kept: the next look asks again (the silent part at once).
  if (unknown) return [...items, { id: 'notKnown', level: 'info' }];
  if (began === changes) cache = { at: Date.now(), items };
  return items;
}

/**
 * (Ratio and disk already have their own messages.) Health items worth a Telegram message when they go bad
 * (after `afterMin`) and when they recover. These are also the VPN's only messages: the watchdog tells nobody,
 * so one outage gives one "down" and one "back", also across restarts.
 */
const SHARED_ALERTS: Record<string, AlertWords> = {
  engines: {
    afterMin: 15,
    he: '⚠️ מנועי ההורדה לא פועלים כבר רבע שעה.',
    heOk: '✅ מנועי ההורדה חזרו לפעול.',
    en: '⚠️ The download engines have not been running for a quarter of an hour.',
    enOk: '✅ The download engines are running again.',
  },
  // Not a line of its own on Home: the fact of system/hostsilent.ts, counted from when the host stopped answering.
  host: {
    afterMin: 10,
    he: '⚠️ סביבת המנועים ב-Mac לא עונה כבר 10 דקות.',
    heOk: '✅ סביבת המנועים עונה שוב.',
    en: "⚠️ The engines' host on the Mac has not answered for 10 minutes.",
    enOk: "✅ The engines' host answers again.",
  },
  vpn: {
    afterMin: 15,
    he: '⚠️ ה-VPN מנותק כבר רבע שעה — ההורדות עצרו.',
    heOk: '✅ ה-VPN חזר.',
    en: '⚠️ The VPN has been disconnected for a quarter of an hour — downloads have stopped.',
    enOk: '✅ The VPN is back.',
  },
  port: {
    afterMin: 30,
    he: '⚠️ אין פורט פתוח ב-VPN כבר חצי שעה — העלאה (ויחס באתר הפרטי) נפגעים.',
    heOk: '✅ הפורט הפתוח חזר.',
    en: '⚠️ No open port on the VPN for half an hour — uploading (and the private site ratio) suffers.',
    enOk: '✅ The open port is back.',
  },
};
/**
 * The shared alerts with each installed private site's own (its items' alerts, and its text for a shared one), and the
 * table for the test that keeps Core's words the same while they are split.
 */
const ALERTS: Record<string, AlertWords> = siteWords(SHARED_ALERTS, (w) => w.alerts);
export { ALERTS as alertWords };

/**
 * One alert, one round. A problem counts from its first bad round; "on its way" (info: the engines starting
 * again after a failed try) neither starts the count nor clears it — the tries in between used to reset it,
 * so engines that kept failing for hours were never reported. Only "ok" clears. An item that was not
 * checked this round (no level) tells nothing either way.
 */
export function alertStep(level: string | undefined, since: number | undefined, alerted: boolean, now: number, afterMin: number): { since?: number; alerted: boolean; send?: 'bad' | 'ok' } {
  if (level === 'error' || level === 'warn') {
    const from = since ?? now;
    return !alerted && now - from >= afterMin * 60_000 ? { since: from, alerted: true, send: 'bad' } : { since: from, alerted };
  }
  if (level === 'ok') return alerted ? { alerted: false, send: 'ok' } : { alerted: false };
  return { since, alerted };
}

/**
 * One round over every alert: what to remember and which messages to send.
 * `held`: the engines are stopped on purpose (a disk switch, Stop everything, a disk disconnected).
 * `lang`: the language the messages are written in.
 * `off`: what is switched off on purpose (a site's helper): the same as held engines, neither a problem nor "working again".
 * `host`: what is said of the engines' host right now (system/hostsilent.ts). "Does not answer" is a problem counted
 * from when it began (also when this round first hears of it later, after a restart of Core); "answers" ends it;
 * nothing said (not given, or the engines not meant to run, or nothing seen yet) tells nothing either way. While it
 * does not answer, the engines' line says only that: it neither starts nor ends the engines' own alert.
 */
export function alertRound(items: HealthItem[], held: boolean, sinceIn: Record<string, number>, alertedIn: string[], now: number, lang: 'he' | 'en' = 'he', off: string[] = [], host?: HostSaid): { since: Record<string, number>; alerted: string[]; send: string[] } {
  const since = { ...sinceIn };
  const alerted = new Set(alertedIn);
  const send: string[] = [];
  for (const [id, a] of Object.entries(ALERTS)) {
    if (((id === 'engines' || id === 'host') && held) || off.includes(id)) {
      // Stopped on purpose: not a problem, and not "working again" either — the count simply starts over.
      delete since[id];
      alerted.delete(id);
      continue;
    }
    const item = items.find((x) => x.id === id);
    // Engines that wait for a library disk that is away are not counted either: the disk has its own message, sooner and
    // with its name (system/diskaway.ts). On Nov 26 this count ran through a ten-minute outage as "watching: engines".
    const waitsForDisk = id === 'engines' && item?.params?.disk === 'library_disk_missing';
    const level = id === 'host' ? (host?.state === 'silent' ? 'warn' : host?.state === 'answers' ? 'ok' : undefined) : id === 'engines' && (host?.state === 'silent' || item?.params?.host || waitsForDisk) ? undefined : item?.level;
    if (id === 'host' && host?.state === 'silent') since[id] = host.since;
    // "On its way" exists only for the engines (starting again after a failed try). For the others "info"
    // is a fine state (a site's helper connected and not yet confirmed, a VPN without port forwarding).
    const step = alertStep(level === 'info' && id !== 'engines' ? 'ok' : level, since[id], alerted.has(id), now, a.afterMin);
    if (step.since === undefined) delete since[id];
    else since[id] = step.since;
    if (step.send === 'bad') send.push(lang === 'en' ? a.en : a.he);
    if (step.send === 'ok') send.push(lang === 'en' ? a.enOk : a.heOk);
    if (step.alerted) alerted.add(id);
    else alerted.delete(id);
  }
  return { since, alerted: [...alerted], send };
}

/**
 * One round of the alerts. `problems`: the "Problems" switch of the Telegram card. With it off nothing is sent,
 * but the round still remembers what it would have told, so nothing goes out late or twice when it is on again.
 */
export async function runHealthAlerts(
  d: Omit<HealthParts, 'page'>,
  send: (text: string) => void,
  problems: () => boolean,
  now = Date.now(),
) {
  if (!d.settings.get().setupComplete) return;
  const items = await buildHealth(d, 0);
  // The language is read when the message goes out, as the notifier does for every other message.
  const lang = d.settings.get().language === 'en' ? 'en' : 'he';
  // A thing that is switched off is not watched: its count and its mark go, with no "back" message (read now, after the
  // check: the switch may have been made while it ran).
  const off = switchedOff(d.settings);
  // The host's word is read now as well, after the check (rule 3): what the check was built on may have ended.
  const round = alertRound(items, d.stack.holds().length > 0, d.state.get<Record<string, number>>('health.badSince') ?? {}, d.state.get<string[]>('health.alerted') ?? [], now, lang, off, hostSaid(d));
  if (problems()) round.send.forEach(send);
  d.state.set('health.badSince', round.since);
  d.state.set('health.alerted', round.alerted);
  // For State now: the records above are this round's (one every five minutes).
  d.state.set('health.roundAt', now);
}

export function startHealthAlerts(
  d: { stack: StackManager; settings: SettingsStore; secrets: SecretsStore; state: StateStore },
  send: (text: string) => void,
  { intervalMs = 5 * 60_000, problems = () => true }: { intervalMs?: number; problems?: () => boolean } = {},
) {
  const run = () => runHealthAlerts(d, send, problems);
  const id = setInterval(() => void run().catch(() => {}), intervalMs);
  const first = setTimeout(() => void run().catch(() => {}), 2 * 60_000);
  return () => {
    clearInterval(id);
    clearTimeout(first);
  };
}
