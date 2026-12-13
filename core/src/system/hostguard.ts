/**
 * The address check: Core has no password, so it refuses what a page of another site can make a browser send it.
 *
 * Two ways in that this closes:
 * - DNS rebinding: a site whose name is made to point at the Mac's address afterwards; the browser then treats Core as
 *   that site and lets its page read and change everything. Such a request carries the foreign NAME in its Host
 *   header. Rule A: a request a browser made is answered only when its Host is a name the Mac can have (an address, a
 *   name of the home network, the outside address's own name, or a name the Android app was seen using).
 * - A page of another site sending a change (a POST with no body, a form): the browser sends the page's own Origin.
 *   Rule B: a change whose Origin is not Core's own address is refused. A change with no Origin at all is the Android
 *   app's own code, the menu bar, curl or a test: those are not browsers, and no page can send a change without one.
 *
 * Rule A only reports (`HOST_RULE_DEFAULT`): it counts what it would refuse and refuses nothing. Rule B refuses from
 * 0.9.424 (`ORIGIN_RULE_DEFAULT`). It reported only from 0.9.416 to 0.9.423: 0.9.415 enforced it, and the owner's
 * Android app showed a black screen away from home (10 Dec). The cause turned out to be a macOS permission window that
 * held Core's thread (system/stallwatch.ts), not this check, and three days of reports had nothing it would have refused.
 *
 * Nothing is asked of the owner: every address the owner uses is accepted as it is. A refusal is counted and said
 * once an hour in the log (by its kind and the SHAPE of the address, never the address), and on the "State now" line.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { remoteHost, storedDomain } from '../remote/remote.ts';

export const HOSTGUARD_KEY = 'hostguard';
/** The names learned from the Android app's own look at the Mac (see `learnable`), newest last. */
export const LEARNED_MAX = 8;
/** How long the outside address's name is kept before it is read again (a remote setup counts within this). */
const TUNNEL_CACHE_MS = 5_000;
/** At most one log line per kind in this time. */
const LOG_EVERY_MS = 60 * 60_000;
/** The counts are written at most this often (a flood of refused requests must not write the database each time). */
const SAVE_EVERY_MS = 60_000;
/** Requests on the outside address's name without Cloudflare Access's mark: `!!` while the last is this recent. */
const NO_ACCESS_RECENT_MS = 24 * 60 * 60_000;

/**
 * Rule A (the Host check) in this release only counts what it would refuse: a name the owner uses that the list above
 * does not know (a router's `.box`, a Tailscale `.ts.net`, a DDNS name) would lock the owner out with no warning. A later
 * version switches it on by its default here, once the reports show it never would refuse the owner's own page;
 * `hostguard.mode` in the state store ('report' or 'enforce') overrides the default on one Mac.
 */
export type HostRuleMode = 'report' | 'enforce';
export const HOST_RULE_DEFAULT: HostRuleMode = 'report';
export const HOST_RULE_MODE_KEY = 'hostguard.mode';
/**
 * Rule B (a change from another site) refuses from 0.9.424: it only reported from 0.9.416 to 0.9.423, and the owner's
 * reports of those three days had nothing it would have refused (his app, his browser, at home and away).
 * `hostguard.originMode` = "report" turns it back to counting only on one Mac.
 */
export const ORIGIN_RULE_DEFAULT: HostRuleMode = 'enforce';
export const ORIGIN_RULE_MODE_KEY = 'hostguard.originMode';
/** At most this many shapes of names kept for "would refuse a page on its own address". */
const OWN_WOULD_MAX = 8;

export type RefuseCode = 'host' | 'origin_null' | 'cross_site' | 'origin_mismatch';
export type NameKind = 'none' | 'ip' | 'localhost' | 'single' | 'local' | 'tunnel' | 'learned' | 'other';
export type Headers = Record<string, string | string[] | undefined>;

export interface GuardRecord {
  refused: number;
  since?: number;
  last?: { at: number; code: RefuseCode; method: string; route: string; host: string; origin?: string };
  /** Refusals of a page on one of the owner's own addresses (the rule broke the owner's own access). */
  own?: { count: number; at: number; code: RefuseCode; route: string };
  /** Requests on the outside address's name that came without Cloudflare Access's mark. */
  noAccess?: { count: number; since: number; at: number };
  learned?: string[];
  /** The Host check's mode when the record was last written. */
  mode?: HostRuleMode;
  /** What the Host check would have refused while it only reports (or could not refuse: `nameUnknown`). */
  would?: { count: number; since: number; at: number; method: string; route: string; host: string };
  /** What Rule B would have refused while it only reports: its code, and the shapes of the Host and the Origin. */
  wouldOrigin?: { count: number; since: number; at: number; code: RefuseCode; method: string; route: string; host: string; origin?: string };
  /** Of those, the pages on their own address (Origin = Host), by the shape of the name: the owner's own, or an attack. */
  ownWould?: Record<string, { count: number; at: number }>;
  /** A tunnel is set up and the outside address's name is not known: the Host check refuses nothing. */
  nameUnknown?: boolean;
  /** Requests refused (or that would be) on a name the check does not know that came through Cloudflare Access. */
  viaAccess?: { count: number; at: number; host: string };
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The Host header as a lower-case name with no port and no final dot ("[::1]" keeps its brackets), and its port. */
export function splitHost(host: string | undefined): { name: string; port: string } {
  const h = (host ?? '').trim().toLowerCase();
  if (!h) return { name: '', port: '' };
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end < 0) return { name: h, port: '' };
    return { name: h.slice(0, end + 1), port: h.slice(end + 1).replace(/^:/, '') };
  }
  const m = /^([^:]*)(?::(\d*))?$/.exec(h);
  if (!m) return { name: h, port: '' }; // a bare IPv6 with no brackets is not a valid Host; judged as a name
  return { name: m[1].replace(/\.$/, ''), port: m[2] ?? '' };
}

const LOCAL_ENDINGS = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localdomain'];

/** What kind of name this is (`name` as `splitHost` gives it). Every kind but `other` is accepted. */
export function nameKind(name: string, tunnel: string | null, learned: readonly string[] = []): NameKind {
  if (!name) return 'none';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || /^\[[0-9a-f:.%a-z]+\]$/.test(name)) return 'ip';
  if (name === 'localhost' || name.endsWith('.localhost')) return 'localhost';
  if (tunnel && name === tunnel) return 'tunnel';
  if (!name.includes('.')) return 'single';
  if (LOCAL_ENDINGS.some((e) => name.endsWith(e))) return 'local';
  if (learned.includes(name)) return 'learned';
  return 'other';
}

/** The shape said in the log and on the State now line: never the name itself. */
export function nameShape(kind: NameKind, name: string): string {
  if (kind === 'other') {
    const tld = /\.([a-z0-9-]{1,24})$/.exec(name)?.[1];
    return tld ? `other .${tld}` : 'other';
  }
  return { none: 'no host', ip: 'ip', localhost: 'localhost', single: 'local name', local: 'local name', tunnel: 'tunnel', learned: 'learned name' }[kind];
}

/**
 * Whether a browser made the request. Over plain http (the home network) a browser sends no Sec-Fetch headers and no
 * Origin on a read of its own address, so its user agent counts too: every browser and WebView says "Mozilla/". The
 * Android app's own code (Dalvik), the menu bar, curl and the players of the TVs other than Chromecast do not.
 */
export function browserMade(h: Headers): boolean {
  return !!(one(h.origin) || one(h['sec-fetch-site']) || one(h['sec-fetch-mode']) || /Mozilla\//.test(one(h['user-agent']) ?? ''));
}

const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const defaultPort = (protocol: string) => (protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '');

/** Whether the request's Origin is the very address it was sent to (scheme's default port counted as none). */
export function originIsHost(h: Headers): boolean {
  const origin = one(h.origin);
  if (!origin) return false;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  const host = splitHost(one(h.host));
  const port = host.port && host.port !== defaultPort(o.protocol) ? `:${host.port}` : '';
  return o.host.replace(/\.(?=:|$)/, '') === `${host.name}${port}`;
}

/** Rule A: a browser's request to a name the Mac cannot have (DNS rebinding), whatever the method. */
export function hostRule(h: Headers, tunnel: string | null, learned: readonly string[] = []): boolean {
  return browserMade(h) && nameKind(splitHost(one(h.host)).name, tunnel, learned) === 'other';
}

/** Rule B: a change sent from another site. Reads are never refused here (Telegram's links, the Cast receivers with
 *  Google's Origin, AirPlay). */
export function originRule(method: string, h: Headers): RefuseCode | null {
  if (!CHANGES.has(method.toUpperCase())) return null;
  const site = (one(h['sec-fetch-site']) ?? '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') return 'cross_site';
  const origin = one(h.origin);
  if (!origin) return null;
  if (origin.trim().toLowerCase() === 'null') return 'origin_null';
  return originIsHost(h) ? null : 'origin_mismatch';
}

/** Why a request is refused with both rules on, or null. `tunnel`: the outside address's name, or null when none. */
export function judge(method: string, h: Headers, tunnel: string | null, learned: readonly string[] = []): RefuseCode | null {
  return hostRule(h, tunnel, learned) ? 'host' : originRule(method, h);
}

/** A source address of the home network, the Mac itself, Tailscale (100.64/10) or a link-local one. */
export function privateSource(ip: string | undefined): boolean {
  const a = (ip ?? '').toLowerCase().replace(/^::ffff:/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) {
    const [x, y] = a.split('.').map(Number);
    return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254);
  }
  return a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
}

/**
 * The Android app's own look at the Mac (`/api/health`, from its code, before it opens the page) on a name of the
 * owner's own DNS: that name is learned, so the page the app then opens on it is accepted too. Only from the home
 * network, only with the app's own user agent and nothing a browser sends.
 */
export function learnable(method: string, url: string, h: Headers, ip: string | undefined): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!/^\/api\/health(\?|$)/.test(url)) return false;
  if (one(h.origin) || one(h.referer) || one(h['sec-fetch-site']) || one(h['sec-fetch-mode'])) return false;
  if (!/^Dalvik\//.test(one(h['user-agent']) ?? '')) return false;
  return privateSource(ip);
}

export interface GuardDeps {
  get: <T>(key: string) => T | null;
  set: (key: string, value: unknown) => void;
  log: (m: string) => void;
  now?: () => number;
  /** Whether a tunnel is set up (its token stored): with no name known for it, the Host check refuses nothing. */
  tunnelSet?: () => boolean;
}

/** The outside address's name as remote/remote.ts names it, from the stored domain or CINEHARBOR_DOMAIN. */
export function tunnelName(get: <T>(key: string) => T | null): string | null {
  const domain = storedDomain(get);
  return domain ? remoteHost(domain).toLowerCase() : null;
}

/** The guard running in this Core (until its server closes): its counts are newer than the saved ones, which are
 *  written at most once a minute. */
let live: { record: () => GuardRecord } | null = null;
/** What State now reads: the running guard's counts, or the saved ones when none runs (a report read elsewhere). */
export function guardRecordNow(get: <T>(key: string) => T | null): GuardRecord | null {
  return live ? live.record() : get<GuardRecord>(HOSTGUARD_KEY);
}

/** The guard of one Fastify server: `hook` goes in as its first `onRequest` hook. */
export function hostGuard(d: GuardDeps) {
  const now = d.now ?? Date.now;
  const rec: GuardRecord = { refused: 0, ...(d.get<GuardRecord>(HOSTGUARD_KEY) ?? {}) };
  let tunnel: { name: string | null; mode: HostRuleMode; originMode: HostRuleMode; set: boolean; at: number } | null = null;
  const loggedAt = new Map<string, number>();
  let savedAt = 0;
  let timer: NodeJS.Timeout | null = null;

  // The outside address's name, the Host check's mode and whether a tunnel is set up, read again after a few seconds.
  const readNow = () => {
    if (!tunnel || now() - tunnel.at > TUNNEL_CACHE_MS) {
      try {
        const m = d.get<string>(HOST_RULE_MODE_KEY);
        const o = d.get<string>(ORIGIN_RULE_MODE_KEY);
        tunnel = { name: tunnelName(d.get), mode: m === 'enforce' || m === 'report' ? m : HOST_RULE_DEFAULT, originMode: o === 'enforce' || o === 'report' ? o : ORIGIN_RULE_DEFAULT, set: !!d.tunnelSet?.(), at: now() };
      } catch {
        // The database did not answer: what was known before (or the defaults).
        tunnel = { name: tunnel?.name ?? null, mode: tunnel?.mode ?? HOST_RULE_DEFAULT, originMode: tunnel?.originMode ?? ORIGIN_RULE_DEFAULT, set: tunnel?.set ?? false, at: now() };
      }
    }
    return tunnel;
  };
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    savedAt = now();
    try {
      d.set(HOSTGUARD_KEY, rec);
    } catch {
      // Not written: the counts stay in memory and go with the next save.
    }
  };
  const saveSoon = () => {
    if (now() - savedAt >= SAVE_EVERY_MS) return save();
    if (!timer) timer = setTimeout(save, SAVE_EVERY_MS - (now() - savedAt));
    timer.unref?.();
  };
  const logOnce = (kind: string, line: string) => {
    const at = loggedAt.get(kind);
    if (at !== undefined && now() - at < LOG_EVERY_MS) return;
    loggedAt.set(kind, now());
    d.log(line);
  };

  const hook = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers as Headers;
    const read = readNow();
    const t = read.name;
    // A tunnel set up before the domain was stored: its name is not known, and refusing names would lock the owner out
    // away from home. The Host check refuses nothing then, and State now asks for the name.
    const nameUnknown = read.set && !t;
    if (rec.nameUnknown !== nameUnknown || rec.mode !== read.mode) {
      rec.nameUnknown = nameUnknown;
      rec.mode = read.mode;
      saveSoon();
    }
    const learned = rec.learned ?? [];
    const host = splitHost(one(h.host));
    const kind = nameKind(host.name, t, learned);
    const route = req.routeOptions?.url ?? '(no such route)';

    // Through the outside address, Cloudflare Access marks every request it let through. One without the mark, on the
    // name with no port (as cloudflared brings it), means the address is no longer protected.
    if (kind === 'tunnel' && !host.port && !one(h['cf-access-jwt-assertion'])) {
      const n = rec.noAccess;
      rec.noAccess = { count: (n?.count ?? 0) + 1, since: n?.since ?? now(), at: now() };
      saveSoon();
      logOnce('no_access', `Address check: ${req.method} ${route} came on the outside address without Cloudflare Access's mark`);
    }

    if (kind === 'other' && learnable(req.method, req.url, h, req.socket?.remoteAddress)) {
      rec.learned = [...learned.filter((n) => n !== host.name), host.name].slice(-LEARNED_MAX);
      save();
      d.log(`Address check: a name the Android app uses (${nameShape(kind, host.name)}) is now accepted`);
      return;
    }

    const shape = nameShape(kind, host.name);
    const viaAccess = () => {
      if (!one(h['cf-access-jwt-assertion'])) return;
      // Never a reason to accept: anybody can send the header. The owner's own way in on a name the check does not know.
      rec.viaAccess = { count: (rec.viaAccess?.count ?? 0) + 1, at: now(), host: shape };
    };
    let code: RefuseCode | null = null;
    if (hostRule(h, t, learned)) {
      if (read.mode === 'enforce' && !nameUnknown) code = 'host';
      else {
        const w = rec.would;
        rec.would = { count: (w?.count ?? 0) + 1, since: w?.since ?? now(), at: now(), method: req.method, route, host: shape };
        // A page on its own address: the owner's own (a name the list does not know), or a rebound attack; the reports
        // tell which before the check is switched on.
        if (originIsHost(h)) {
          const own = { ...(rec.ownWould ?? {}) };
          own[shape] = { count: (own[shape]?.count ?? 0) + 1, at: now() };
          rec.ownWould = Object.fromEntries(Object.entries(own).sort((a, b) => b[1].at - a[1].at).slice(0, OWN_WOULD_MAX));
        }
        viaAccess();
        saveSoon();
        logOnce('would_host', `Address check: would refuse ${req.method} ${route} (host: ${shape}${originIsHost(h) ? ', its own page' : ''}); the Host check only reports${nameUnknown ? ' (the outside name is not known)' : ''}; ${rec.would.count} since ${new Date(rec.would.since).toISOString()}`);
      }
    }
    const originRaw = one(h.origin);
    let originName = '';
    try {
      originName = originRaw && originRaw !== 'null' ? splitHost(new URL(originRaw).host).name : '';
    } catch {
      originName = '';
    }
    const originKind = originName ? nameKind(originName, t, learned) : null;
    const originShape = originRaw === undefined ? undefined : originRaw.trim().toLowerCase() === 'null' ? 'null' : originKind ? nameShape(originKind, originName) : 'unreadable';
    if (!code) {
      const byOrigin = originRule(req.method, h);
      if (byOrigin && read.originMode !== 'enforce') {
        // Only counted: what Rule B would have refused, with the shapes of both addresses, so a report tells whether it
        // is the owner's own page (both of the Mac's names, e.g. a Host the tunnel rewrites) or another site.
        const w = rec.wouldOrigin;
        rec.wouldOrigin = { count: (w?.count ?? 0) + 1, since: w?.since ?? now(), at: now(), code: byOrigin, method: req.method, route, host: shape, ...(originShape ? { origin: originShape } : {}) };
        saveSoon();
        logOnce(`would_${byOrigin}`, `Address check: would refuse ${req.method} ${route} (${byOrigin}; host: ${shape}${originShape ? `, origin: ${originShape}` : ''}); the change check only reports`);
        return;
      }
      code = byOrigin;
    }
    if (!code) return;
    if (code === 'host') viaAccess();
    rec.refused++;
    rec.since ??= now();
    rec.last = { at: now(), code, method: req.method, route, host: shape, ...(originShape ? { origin: originShape } : {}) };
    // The owner's own page refused: both the address asked and the page's own address are ones the Mac accepts.
    if (kind !== 'other' && originKind && originKind !== 'other') rec.own = { count: (rec.own?.count ?? 0) + 1, at: now(), code, route };
    saveSoon();
    logOnce(code, `Address check: refused ${req.method} ${route} (${code}; host: ${shape}${originShape ? `, origin: ${originShape}` : ''}); ${rec.refused} refused since ${new Date(rec.since).toISOString()}`);

    reply.code(403).header('Cache-Control', 'no-store');
    // A page opened by its address (the browser asks for a page): a page that says it in both languages, since the
    // app's own page cannot be loaded from this address to say it (its words are the web's `page.addressRefused`).
    const wantsPage = req.method === 'GET' && !req.url.startsWith('/api/') && /text\/html/.test(one(h.accept) ?? '');
    if (wantsPage) return reply.type('text/html; charset=utf-8').send(REFUSED_PAGE);
    return reply.send({ error: 'address_refused' });
  };

  const me = { record: () => rec };
  live = me;
  const stop = () => {
    // Counts still waiting for their minute are written now, not lost with the server.
    if (timer) save();
    if (live === me) live = null;
  };
  return { hook, record: () => rec, flush: save, stop };
}

const REFUSED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CineHarbor</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:24px 16px;line-height:1.5}p{max-width:36em;margin:0 auto 16px}</style></head>
<body><p dir="rtl" lang="he">הדף נפתח דרך כתובת שה-Mac לא מכיר, ולכן הוא לא נפתח. פתח את CineHarbor דרך הכתובת הרגילה שלו.</p>
<p dir="ltr" lang="en">This page was opened through an address the Mac does not know, so it did not open. Open CineHarbor through its usual address.</p></body></html>`;

/** The "State now" line: refusals since when, the last one's kind; `!!` when the check refused the owner's own page, and
 *  when the outside address came without Cloudflare Access's mark lately. No line before anything was refused or learned. */
export function hostGuardLine(rec: GuardRecord | null, now: number): { machine: string; state: string; since?: string; detail?: string; broken: string[] } | null {
  if (!rec || (!rec.refused && !rec.noAccess && !rec.learned?.length && !rec.would && !rec.wouldOrigin && !rec.nameUnknown && !rec.viaAccess)) return null;
  const iso = (t: number) => new Date(t).toISOString();
  const broken: string[] = [];
  if (rec.own) broken.push(`the check refused ${rec.own.count} request(s) of a page on one of the Mac's own addresses (last ${iso(rec.own.at)}, ${rec.own.code}, ${rec.own.route}): the rule broke the owner's own access`);
  if (rec.noAccess && now - rec.noAccess.at < NO_ACCESS_RECENT_MS) broken.push(`${rec.noAccess.count} request(s) on the outside address without Cloudflare Access's mark since ${iso(rec.noAccess.since)} (last ${iso(rec.noAccess.at)}): the address may no longer be protected`);
  if (rec.nameUnknown) broken.push("the outside address's name is not known: set it in Settings → Remote access (until then the Host check refuses nothing)");
  if (rec.viaAccess && now - rec.viaAccess.at < NO_ACCESS_RECENT_MS) broken.push(`${rec.viaAccess.count} request(s) through Cloudflare Access on a name the check does not know (${rec.viaAccess.host}, last ${iso(rec.viaAccess.at)}) were refused or would be: the owner's own way in from away`);
  const l = rec.last;
  const w = rec.would;
  const state = [
    (rec.mode ?? HOST_RULE_DEFAULT) === 'enforce' ? 'Host check on' : 'Host check reports only',
    rec.refused && rec.since ? `refused ${rec.refused} since ${iso(rec.since)}${l ? `; last: ${l.code} on ${l.method} ${l.route} (host: ${l.host}${l.origin ? `, origin: ${l.origin}` : ''}) at ${iso(l.at)}` : ''}` : 'nothing refused',
    w ? `the Host check would have refused ${w.count} since ${iso(w.since)}; last: ${w.method} ${w.route} (host: ${w.host}) at ${iso(w.at)}` : null,
    rec.wouldOrigin ? `the change check would have refused ${rec.wouldOrigin.count} since ${iso(rec.wouldOrigin.since)}; last: ${rec.wouldOrigin.code} on ${rec.wouldOrigin.method} ${rec.wouldOrigin.route} (host: ${rec.wouldOrigin.host}${rec.wouldOrigin.origin ? `, origin: ${rec.wouldOrigin.origin}` : ''}) at ${iso(rec.wouldOrigin.at)}` : null,
  ].filter(Boolean).join('; ');
  const own = Object.entries(rec.ownWould ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  const detail = [
    own.length ? `would refuse a page on its own address: ${own.map(([k, v]) => `${k} ×${v.count}`).join(', ')} (the owner's own name, or a rebound attack)` : null,
    rec.learned?.length ? `${rec.learned.length} name(s) learned from the Android app` : null,
  ].filter(Boolean).join('; ') || undefined;
  return { machine: 'Address check', state, ...(rec.since ? { since: iso(rec.since) } : {}), ...(detail ? { detail } : {}), broken };
}
