import { http, HttpError } from './http.ts';

/** Where the client says what qBittorrent did not do as asked: Core's log, set once at start (server.ts). */
let say: (m: string) => void = () => {};
export const setQbitLog = (log: (m: string) => void) => void (say = log);
/**
 * The start gate (docs 6.25): every start and recheck of a torrent asks it, with each torrent's row read right before.
 * It answers why a row may not be started now (`disk-away`, `unknown-disk`) or null. Set once at start (server.ts);
 * not set (tests that build a client by hand), every row may start, as before the gate.
 */
export type StartHold = { hash: string; why: 'disk-away' | 'unknown-disk' | 'low-space' | 'unknown' };
export type StartResult = { done: string[]; held: StartHold[] };
type Gate = { hold: (row: { hash: string; save_path?: string }) => 'disk-away' | 'unknown-disk' | 'low-space' | null; noted?: (r: StartResult, what: 'start' | 'recheck') => void };
let gate: Gate | null = null;
export const setStartGate = (g: Gate | null) => void (gate = g);
/** True when the gate started every hash asked (a caller that saved an intent keeps it otherwise). */
export const startedAll = (r: StartResult | void) => !r || r.held.length === 0;

/** The categories found with another save path, said once per run of Core (the pack code asks before every pack). */
const otherPathSaid = new Set<string>();

/*
 * What setShareLimits asks for every torrent it is used on (only the private site's seeding guard uses it). Spelt
 * exactly as qBittorrent 5.3 spells them: it answers 200 to a value it does not know and stores "Default"
 * (then the global action and mode apply), so a misspelt value is seen only by reading the torrent back.
 */
/** When a limit is reached the torrent is stopped, never removed by qBittorrent itself, whatever the global action. */
export const SHARE_LIMIT_ACTION = 'Stop';
/** Stopped when the ratio OR the time is reached: what the site's rule allows, and what the guard judges by. */
export const SHARE_LIMITS_MODE = 'MatchAny';
/** No "inactive seeding" limit: seeding while nobody downloads still counts on the site, so it must never stop one. */
export const INACTIVE_SEEDING_LIMIT = -1;

/** qBittorrent WebUI API v2. Auth is bypassed for local subnets (see stack/seed.ts). */
export class QbitClient {
  constructor(public baseUrl: string) {}

  version() {
    return http<string>(`${this.baseUrl}/api/v2/app/version`);
  }

  setPreferences(prefs: Record<string, unknown>) {
    return http(`${this.baseUrl}/api/v2/app/setPreferences`, {
      method: 'POST',
      body: new URLSearchParams({ json: JSON.stringify(prefs) }),
    });
  }

  preferences() {
    return http<Record<string, unknown>>(`${this.baseUrl}/api/v2/app/preferences`);
  }

  /** 1 = the alternative ("slow") speed limits are in force, 0 = the normal ones. Any other answer tells nothing. */
  async speedLimitsMode(): Promise<0 | 1> {
    // The same limit as preferences(): any delay that lets the library copy's cap through lets viewing mode's round through.
    const v = await http<unknown>(`${this.baseUrl}/api/v2/transfer/speedLimitsMode`);
    if (v !== 0 && v !== 1 && v !== '0' && v !== '1') throw new Error(`speedLimitsMode: unexpected answer ${String(v).slice(0, 40)}`);
    return Number(v) === 1 ? 1 : 0;
  }

  /** Sets the mode. Never a toggle: the same request twice (two rounds, two devices) must not undo itself. */
  async setSpeedLimitsMode(mode: 0 | 1): Promise<void> {
    await http(`${this.baseUrl}/api/v2/transfer/setSpeedLimitsMode`, { method: 'POST', body: new URLSearchParams({ mode: String(mode) }) });
  }

  /** `timeoutMs`: only the page-loading routes give one (their five seconds); everybody else keeps the usual limit. */
  torrents(timeoutMs?: number) {
    return http<{ hash: string; priority: number; state: string; dlspeed: number; eta: number; progress: number; num_seeds: number }[]>(`${this.baseUrl}/api/v2/torrents/info`, { timeoutMs });
  }

  /** Queue position changes: top, bottom, up (increase), down (decrease). */
  move(hash: string | string[], where: 'top' | 'bottom' | 'up' | 'down') {
    const endpoint = { top: 'topPrio', bottom: 'bottomPrio', up: 'increasePrio', down: 'decreasePrio' }[where];
    // Several at once (a whole show) move together, keeping their order among themselves.
    const hashes = (Array.isArray(hash) ? hash : [hash]).map((h) => h.toLowerCase()).join('|');
    return http(`${this.baseUrl}/api/v2/torrents/${endpoint}`, { method: 'POST', body: new URLSearchParams({ hashes }) });
  }

  transferInfo(timeoutMs?: number) {
    return http<{ dl_info_speed: number; up_info_speed: number; connection_status: string; dht_nodes: number }>(`${this.baseUrl}/api/v2/transfer/info`, { timeoutMs });
  }

  /** Adds a .torrent file (raw bytes) with its own category, save path and share limits. */
  addTorrentFile(file: Buffer, name: string, o: { category: string; savepath: string; ratioLimit: number; seedingTimeLimit: number }) {
    const form = new FormData();
    form.append('torrents', new Blob([new Uint8Array(file)], { type: 'application/x-bittorrent' }), name);
    form.append('category', o.category);
    form.append('savepath', o.savepath);
    form.append('ratioLimit', String(o.ratioLimit));
    form.append('seedingTimeLimit', String(o.seedingTimeLimit));
    form.append('autoTMM', 'false');
    form.append('addToTopOfQueue', 'true');
    return http(`${this.baseUrl}/api/v2/torrents/add`, { method: 'POST', body: form });
  }

  /** Adds a torrent by link (a magnet), with its own category and save path. */
  addTorrentUrl(url: string, o: { category: string; savepath: string }) {
    const form = new FormData();
    form.append('urls', url);
    form.append('category', o.category);
    form.append('savepath', o.savepath);
    form.append('autoTMM', 'false');
    form.append('addToTopOfQueue', 'true');
    return http(`${this.baseUrl}/api/v2/torrents/add`, { method: 'POST', body: form });
  }

  /**
   * A torrent's own share limits (-1 none, -2 its category's limit where the category has one, else the global one).
   * qBittorrent 5.3 refuses the request without an action and a mode (HTTP 400), so both are always sent, with no
   * inactive limit: see SHARE_LIMIT_ACTION.
   */
  setShareLimits(hashes: string[], ratioLimit: number, seedingTimeLimit: number) {
    return http(`${this.baseUrl}/api/v2/torrents/setShareLimits`, {
      method: 'POST',
      body: new URLSearchParams({
        hashes: hashes.join('|'),
        ratioLimit: String(ratioLimit),
        seedingTimeLimit: String(seedingTimeLimit),
        inactiveSeedingTimeLimit: String(INACTIVE_SEEDING_LIMIT),
        shareLimitAction: SHARE_LIMIT_ACTION,
        shareLimitsMode: SHARE_LIMITS_MODE,
      }),
    });
  }

  deleteTorrents(hashes: string[], deleteFiles: boolean) {
    return http(`${this.baseUrl}/api/v2/torrents/delete`, { method: 'POST', body: new URLSearchParams({ hashes: hashes.join('|'), deleteFiles: String(deleteFiles) }) });
  }

  /**
   * Makes a category with its save path. Never throws: whatever went wrong, the add that follows says so. A category
   * that exists already is answered 409 and keeps the save path it has; nothing here changes it (the owner may have set
   * it on purpose). Its path is read back, and one that is not the one asked for is said once per run of Core.
   */
  async createCategory(category: string, savePath: string): Promise<void> {
    try {
      await http(`${this.baseUrl}/api/v2/torrents/createCategory`, { method: 'POST', body: new URLSearchParams({ category, savePath }) });
      return;
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 409)) return;
    }
    const all = await http<Record<string, { savePath?: string }>>(`${this.baseUrl}/api/v2/torrents/categories`).catch(() => null);
    const has = all?.[category]?.savePath;
    // Not read: "could not find out" says nothing. The same folder written with or without its closing slash is the same.
    if (typeof has !== 'string' || has.replace(/\/+$/, '') === savePath.replace(/\/+$/, '')) return;
    const key = `${category}\n${savePath}\n${has}`;
    if (otherPathSaid.has(key)) return;
    otherPathSaid.add(key);
    say(`qBittorrent: the category "${category}" already exists with the save path ${has || "(qBittorrent's default folder)"}, not ${savePath} — left as it is`);
  }

  /** Every category with its save path (rejects when qBittorrent does not answer: "not known"). */
  categories() {
    return http<Record<string, { name?: string; savePath?: string }>>(`${this.baseUrl}/api/v2/torrents/categories`);
  }

  /** Removes categories (their torrents, if any, keep their data and lose only the category). */
  removeCategories(names: string[]) {
    return http(`${this.baseUrl}/api/v2/torrents/removeCategories`, { method: 'POST', body: new URLSearchParams({ categories: names.join('\n') }) });
  }

  /** Sets an existing category's save path. Never moves a torrent in manual management (docs 6.25: the triggers off first). */
  editCategory(category: string, savePath: string) {
    return http(`${this.baseUrl}/api/v2/torrents/editCategory`, { method: 'POST', body: new URLSearchParams({ category, savePath }) });
  }

  /** Per-torrent upload cap in bytes/s (0 = unlimited). */
  setUploadLimit(hashes: string[], bytesPerSecond: number) {
    return http(`${this.baseUrl}/api/v2/torrents/setUploadLimit`, { method: 'POST', body: new URLSearchParams({ hashes: hashes.join('|'), limit: String(bytesPerSecond) }) });
  }

  /** qBittorrent 5 names it stop/start (4.x: pause/resume) — try the new one, fall back. */
  async stopTorrents(hashes: string[]) {
    const body = () => new URLSearchParams({ hashes: hashes.join('|') });
    await http(`${this.baseUrl}/api/v2/torrents/stop`, { method: 'POST', body: body() }).catch(() => http(`${this.baseUrl}/api/v2/torrents/pause`, { method: 'POST', body: body() }));
  }

  /**
   * Starts what the gate lets through and returns what it held (docs 6.25): a torrent whose save path is on a disk that
   * is not there, or on no library disk with downloads on, is never started; when its row cannot be read (no answer, or
   * not listed: qBittorrent still loading), every hash is held. A caller keeps its saved intent for each held hash.
   */
  async startTorrents(hashes: string[]): Promise<StartResult> {
    const r = await this.gated(hashes);
    if (r.done.length) {
      const body = () => new URLSearchParams({ hashes: r.done.join('|') });
      await http(`${this.baseUrl}/api/v2/torrents/start`, { method: 'POST', body: body() }).catch(() => http(`${this.baseUrl}/api/v2/torrents/resume`, { method: 'POST', body: body() }));
    }
    gate?.noted?.(r, 'start');
    return r;
  }

  /** The gate's read: the rows asked about, right before the act; each one judged by its save path. */
  private async gated(hashes: string[]): Promise<StartResult> {
    if (!gate || !hashes.length) return { done: [...hashes], held: [] };
    const g = gate;
    const rows = await http<{ hash: string; save_path?: string }[]>(`${this.baseUrl}/api/v2/torrents/info?hashes=${encodeURIComponent(hashes.map((h) => h.toLowerCase()).join('|'))}`).catch(() => null);
    if (!Array.isArray(rows)) {
      say(`Start gate: qBittorrent's list did not come, ${hashes.length} torrent(s) not started now (their owners keep them)`);
      return { done: [], held: hashes.map((hash) => ({ hash, why: 'unknown' as const })) };
    }
    const byHash = new Map(rows.map((t) => [String(t.hash).toLowerCase(), t]));
    const done: string[] = [];
    const held: StartHold[] = [];
    for (const hash of hashes) {
      const row = byHash.get(hash.toLowerCase());
      const why = row ? g.hold(row) : 'unknown';
      if (why) held.push({ hash, why });
      else done.push(hash);
    }
    if (held.length) say(`Start gate: ${held.length} torrent(s) not started (${[...new Set(held.map((x) => x.why))].join(', ')}): ${held.slice(0, 5).map((x) => x.hash.slice(0, 8)).join(', ')}`);
    return { done, held };
  }

  /** A torrent's tracker addresses, whether or not they answer right now (the list only names a working one). */
  async trackers(hash: string): Promise<string[]> {
    const list = await http<{ url: string }[]>(`${this.baseUrl}/api/v2/torrents/trackers?hash=${hash}`);
    return list.map((x) => x.url).filter((u) => /^[a-z]+:\/\//i.test(u)); // not the "** [DHT] **" rows
  }

  /** One torrent's row of the list (an empty list: qBittorrent does not have it). What the share reads of it. */
  torrent(hash: string) {
    return http<{ hash: string; name?: string; tracker?: string; infohash_v1?: string; infohash_v2?: string; private?: boolean }[]>(`${this.baseUrl}/api/v2/torrents/info?hashes=${encodeURIComponent(hash.toLowerCase())}`);
  }

  /** A torrent's properties; `is_private` is its private flag (qBittorrent 4.6 and later). */
  properties(hash: string) {
    return http<{ is_private?: boolean }>(`${this.baseUrl}/api/v2/torrents/properties?hash=${encodeURIComponent(hash.toLowerCase())}`);
  }

  files(hash: string) {
    return http<{ name: string; index?: number; size?: number; progress?: number; priority?: number }[]>(`${this.baseUrl}/api/v2/torrents/files?hash=${hash}`);
  }

  /** Which files of a torrent to download (0 = skip). */
  setFilePriority(hash: string, indexes: number[], priority: number) {
    return http(`${this.baseUrl}/api/v2/torrents/filePrio`, { method: 'POST', body: new URLSearchParams({ hash, id: indexes.join('|'), priority: String(priority) }) });
  }

  renameFile(hash: string, oldPath: string, newPath: string) {
    return http(`${this.baseUrl}/api/v2/torrents/renameFile`, { method: 'POST', body: new URLSearchParams({ hash, oldPath, newPath }) });
  }

  renameFolder(hash: string, oldPath: string, newPath: string) {
    return http(`${this.baseUrl}/api/v2/torrents/renameFolder`, { method: 'POST', body: new URLSearchParams({ hash, oldPath, newPath }) });
  }

  /** A recheck goes through the same gate as a start (a recheck of a torrent whose disk is gone writes in its place). */
  async recheck(hashes: string[]): Promise<StartResult> {
    const r = await this.gated(hashes);
    if (r.done.length) await http(`${this.baseUrl}/api/v2/torrents/recheck`, { method: 'POST', body: new URLSearchParams({ hashes: r.done.join('|') }) });
    gate?.noted?.(r, 'recheck');
    return r;
  }

  /** qBittorrent's own log: warnings and critical messages only (file errors show up here). Timestamps in seconds since 1970. */
  warnings() {
    return http<{ id: number; message: string; timestamp: number; type: number }[]>(`${this.baseUrl}/api/v2/log/main?normal=false&info=false&warning=true&critical=true`);
  }
}
