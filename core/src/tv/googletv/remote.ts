/**
 * The Google TV Streamer's remote (docs/STATE-MACHINES.md 10.34): pairing once with the code the TV shows, then a
 * remote like the real one, on the owner's taps only.
 *
 * One device goes: not paired → asking (Core connects to the pairing port and asks; the TV then shows a code) →
 * code (the page asks the owner for it; 3 minutes) → verifying (the code's secret is sent; the TV's answer is waited
 * for) → paired, or the try ends with a reason. Then its remote: opened when the page shows it, one connection per
 * device, closed when the page hides it or after a minute without a tap.
 *
 * THE RULES IT KEEPS
 *  - Nothing shows on a TV without the owner's tap: only `startPair` asks for a code, and only the Pair route calls
 *    it. Nothing connects by itself: no timer, no start of Core, no list. Keys are sent once each, on a tap, never
 *    again by themselves.
 *  - One pairing at a time in the house. The try is saved before the TV is reached (`googletv.lastTry`, its phase),
 *    so a restart in the middle is said as such; the exchange itself (the open connection) is memory only, and the
 *    code leaves the TV by itself.
 *  - This Mac's certificate and key are a secret: made once, at the first pairing, written to the secrets store
 *    (`googleTvClient`) before the TV is ever shown them, and never in the state store, a log, a report or an answer.
 *    The record of a pairing (`googletvs`) is written only once the TV has taken the code.
 *  - A device that does not answer has told nothing: it is "not reached now", never unpaired. A TV that refuses the
 *    certificate is said so ("pair again"); its record stays until the owner pairs again or taps Forget.
 *  - Every wait has a limit (below), and every connection is closed on every way out.
 */
import crypto from 'node:crypto';
import { makeClientCert, pairingSecret, rsaNumbers } from './cert.ts';
import { GtvSocket, LinkError, PAIR_PORT, REMOTE_PORT, RemoteLink, pairAsk, pairFinish, type Identity, type LinkFail } from './link.ts';

/** The remote's keys by name: an Android key code, or an app opened by its link (the real remote's two app keys). */
export const GTV_KEYS = {
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  select: 23,
  back: 4,
  home: 3,
  play_pause: 85,
  rewind: 89,
  fast_forward: 90,
  volume_up: 24,
  volume_down: 25,
  mute: 164,
  power: 26,
  input: 178,
  settings: 176,
  delete: 67,
  enter: 66,
  youtube: 'https://www.youtube.com',
  netflix: 'https://www.netflix.com/title',
} as const;
export type GtvKey = keyof typeof GTV_KEYS;
export const isGtvKey = (k: unknown): k is GtvKey => typeof k === 'string' && Object.hasOwn(GTV_KEYS, k);

/** The stored record of a paired device: which (by its mark in Devices at home), since when, and a mark of its key. */
export interface GtvRecord {
  id: string;
  pairedAt: number;
  /** A mark of the TV's own key as the pairing saw it (keyed with this install's secret): never the key. */
  tvKey: string | null;
}
export type GtvTryEnd = 'in progress' | 'paired' | 'cancelled' | 'cut by a restart' | 'not_found' | LinkFail | 'store_failed';
interface LastTry {
  at: number;
  phase: 'asking' | 'code' | 'verifying';
  end: GtvTryEnd;
  endedAt?: number;
  steps: string[];
}
interface RemoteRecord {
  openedAt: number;
  closedAt: number | null;
  end: string | null;
  keys: Partial<Record<GtvKey | 'text', number>>;
  notSent: number;
  /** Whether the TV's key on the remote port was the one the pairing saw (null: not read). */
  sameKey: boolean | null;
  steps: string[];
}
interface Attempt {
  id: string;
  phase: 'asking' | 'code' | 'verifying';
  since: number;
  until: number;
  sock: GtvSocket | null;
  timer: NodeJS.Timeout | null;
}
interface Conn {
  record: RemoteRecord;
  ready: Promise<RemoteLink | null>;
  link: RemoteLink | null;
  failure: 'not_found' | LinkFail | null;
  chain: Promise<unknown>;
  idle: NodeJS.Timeout | null;
  closing: boolean;
}
type Vol = { level: number; muted: boolean };
export interface GoogleTvDeps {
  state: { get<T>(key: string): T | null; set(key: string, value: unknown): void };
  secrets: { get(): { googleTvClient?: string }; set(p: { googleTvClient?: string }): void };
  /** Where the device is now, by its mark (a fresh look of Devices at home); null: not found, or the look told nothing. */
  target: (id: string) => Promise<{ host: string } | null>;
  /** Opens a TLS connection (tests: to a stand-in on this machine). */
  open?: (host: string, port: number, id: Identity, ms: number) => Promise<GtvSocket>;
  /** The volume through the LG TV of the device's path to the screen (the Streamer's own CEC often does not reach). */
  volume?: { has(id: string): boolean; level(id: string): Vol | null; act(id: string, act: 'up' | 'down' | { mute: boolean }): Promise<{ ok: boolean; error?: string; volume?: Vol }> };
  /** A new certificate (tests: one made once). */
  makeCert?: () => Identity;
  log: (m: string) => void;
  now?: () => number;
}

const KEPT_STEPS = 40;
const ENDS_SHOWN_MS = 10 * 60_000;

export class GoogleTvRemote {
  limits = {
    connectMs: 5000,
    stepMs: 10_000,
    askMs: 30_000,
    codeMs: 3 * 60_000,
    verifyMs: 20_000,
    remoteReadyMs: 8000,
    remoteOpenMs: 15_000,
    remoteIdleMs: 60_000,
  };
  private attempt: Attempt | null = null;
  /** How each device's last try ended, for the page (10 minutes). */
  private ends = new Map<string, { end: GtvTryEnd; at: number }>();
  private remotes = new Map<string, Conn>();
  private now: () => number;
  constructor(private d: GoogleTvDeps) {
    this.now = d.now ?? Date.now;
  }

  // ---- what is kept --------------------------------------------------------------------------------------------
  records(): GtvRecord[] {
    const list = this.d.state.get<GtvRecord[]>('googletvs');
    return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && typeof r.pairedAt === 'number') : [];
  }
  paired(id: string): boolean {
    return this.records().some((r) => r.id === id) && !!this.identity();
  }
  private identity(): (Identity & { salt: string }) | null {
    try {
      const v = JSON.parse(this.d.secrets.get().googleTvClient ?? 'null') as (Identity & { salt: string }) | null;
      return v && typeof v.cert === 'string' && typeof v.key === 'string' && typeof v.salt === 'string' ? v : null;
    } catch {
      return null;
    }
  }
  /** This Mac's certificate: the one kept, or a new one, written before it is ever used (rule 1). */
  private ensureIdentity(): Identity & { salt: string } {
    const had = this.identity();
    if (had) return had;
    const made = (this.d.makeCert ?? (() => makeClientCert()))();
    const id = { ...made, salt: crypto.randomBytes(16).toString('hex') };
    this.d.secrets.set({ googleTvClient: JSON.stringify(id) });
    // Read back: what is used is what is kept.
    const kept = this.identity();
    if (!kept) throw new Error('store_failed');
    return kept;
  }
  private saveTry(t: LastTry): void {
    try {
      this.d.state.set('googletv.lastTry', { ...t, steps: t.steps.slice(-KEPT_STEPS) });
    } catch {
      /* the log still says it */
    }
  }
  private lastTry(): LastTry | null {
    return this.d.state.get<LastTry>('googletv.lastTry');
  }

  /** At the start of Core: a try or a remote saved as going on was cut by the restart. Nothing is sent. */
  recover(): void {
    const t = this.lastTry();
    if (t?.end === 'in progress') this.saveTry({ ...t, end: 'cut by a restart', endedAt: this.now() });
    try {
      const all = this.d.state.get<Record<string, RemoteRecord>>('googletv.remote') ?? {};
      const cut = Object.keys(all).filter((k) => all[k] && all[k].closedAt == null);
      if (cut.length) this.d.state.set('googletv.remote', { ...all, ...Object.fromEntries(cut.map((k) => [k, { ...all[k], closedAt: this.now(), end: 'cut by a restart' }])) });
    } catch {
      /* again at the next start */
    }
  }

  // ---- the page's list -----------------------------------------------------------------------------------------
  list(): { paired: { id: string; pairedAt: number }[]; attempt: { id: string; phase: string; until: number } | null; ends: Record<string, { end: GtvTryEnd; at: number }>; remotes: Record<string, { on: boolean | null; failure: string | null; lgVolume: boolean }> } {
    const now = this.now();
    for (const [k, v] of this.ends) if (now - v.at > ENDS_SHOWN_MS) this.ends.delete(k);
    const a = this.attempt;
    return {
      paired: this.identity() ? this.records().map((r) => ({ id: r.id, pairedAt: r.pairedAt })) : [],
      attempt: a ? { id: a.id, phase: a.phase, until: a.until } : null,
      ends: Object.fromEntries(this.ends),
      remotes: Object.fromEntries([...this.remotes].map(([k, c]) => [k, { on: c.link?.on ?? null, failure: c.failure, lgVolume: !!this.d.volume?.has(k) }])),
    };
  }
  summary(): { pairing: { phase: string; since: number; until: number } | null; paired: number; remotes: number } {
    const a = this.attempt;
    return { pairing: a ? { phase: a.phase, since: a.since, until: a.until } : null, paired: this.records().length, remotes: this.remotes.size };
  }

  // ---- pairing -------------------------------------------------------------------------------------------------
  /** The owner's "Pair": the only request that makes a TV show a code. Answers at once. */
  startPair(id: string): { ok: true } | { ok: false; error: 'busy_other' | 'store_failed' } {
    const a = this.attempt;
    if (a && a.id === id) return { ok: true };
    if (a) return { ok: false, error: 'busy_other' };
    this.closeRemote(id, 'a pairing started', true);
    const since = this.now();
    const t: LastTry = { at: since, phase: 'asking', end: 'in progress', steps: [] };
    // Saved before the TV is reached (rule 1): a restart from here on is "cut by a restart".
    this.saveTry(t);
    const att: Attempt = { id, phase: 'asking', since, until: since + this.limits.askMs, sock: null, timer: null };
    this.attempt = att;
    this.ends.delete(id);
    this.arm(att, t, this.limits.askMs);
    this.d.log('Google TV remote: pairing asked by the owner');
    this.ask(att, t).catch(() => this.endTry(att, t, 'closed'));
    return { ok: true };
  }
  private trace(t: LastTry): (l: string) => void {
    return (l) => {
      t.steps.push(l);
      if (t.steps.length > KEPT_STEPS) t.steps.shift();
    };
  }
  /** The try's own limit for this phase: at its end the try ends, whatever is waited for (rule 7). */
  private arm(att: Attempt, t: LastTry, ms: number): void {
    if (att.timer) clearTimeout(att.timer);
    att.until = this.now() + ms;
    att.timer = setTimeout(() => {
      if (this.attempt !== att) return;
      this.trace(t)(`the ${att.phase} phase was not over in time`);
      this.endTry(att, t, 'took_too_long');
    }, ms);
    att.timer.unref?.();
  }
  private async ask(att: Attempt, t: LastTry): Promise<void> {
    const trace = this.trace(t);
    let identity: Identity;
    try {
      identity = this.ensureIdentity();
    } catch {
      return this.endTry(att, t, 'store_failed');
    }
    const where = await this.d.target(att.id).catch(() => null);
    if (this.attempt !== att) return;
    if (!where) {
      trace('the device was not found on the network');
      return this.endTry(att, t, 'not_found');
    }
    let sock: GtvSocket;
    try {
      sock = await this.openSock(where.host, PAIR_PORT, identity);
    } catch (err) {
      trace('could not connect to the pairing port');
      return this.endTry(att, t, err instanceof LinkError ? err.why : 'no_answer');
    }
    if (this.attempt !== att) return void sock.close();
    att.sock = sock;
    trace('connected to the pairing port');
    try {
      await pairAsk(sock, 'CineHarbor', this.limits.stepMs, trace);
    } catch (err) {
      return this.endTry(att, t, err instanceof LinkError ? err.why : 'garbage');
    }
    if (this.attempt !== att) return;
    att.phase = 'code';
    t.phase = 'code';
    this.saveTry(t);
    this.arm(att, t, this.limits.codeMs);
    trace('the code is on the TV');
    // The TV closing the connection while the code waits (the owner pressed Back on it) ends the try.
    void sock.closed.then(() => {
      if (this.attempt === att && att.phase === 'code') {
        trace('the TV closed the connection while the code waited');
        this.endTry(att, t, 'closed');
      }
    });
  }

  /**
   * The code the owner typed. A code that does not fit the keys is said at once (`bad_code`) and nothing is sent: the
   * code on the TV still holds. Else the secret is sent and the answer waited for behind this answer.
   */
  sendCode(id: string, code: string): { ok: true } | { ok: false; error: 'bad_code' | 'no_try' } {
    const att = this.attempt;
    const t = this.lastTry();
    if (!att || att.id !== id || att.phase !== 'code' || !att.sock || !t) return { ok: false, error: 'no_try' };
    const identity = this.identity();
    if (!identity) return { ok: false, error: 'no_try' };
    const clean = code.replace(/\s/g, '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return { ok: false, error: 'bad_code' };
    const sock = att.sock;
    // A code that does not fit the keys is found here, before anything is sent: the code on the TV still holds.
    if (!pairFitNow(sock, identity, clean)) return { ok: false, error: 'bad_code' };
    const trace = this.trace(t);
    att.phase = 'verifying';
    t.phase = 'verifying';
    this.saveTry(t);
    this.arm(att, t, this.limits.verifyMs);
    pairFinish(sock, identity, clean, this.limits.stepMs, trace)
      .then((r) => {
        if (this.attempt !== att) return;
        if (r === 'paired') this.paired_(att, t, sock, identity);
        else this.endTry(att, t, 'garbage');
      })
      .catch((err) => this.attempt === att && this.endTry(att, t, err instanceof LinkError ? err.why : 'garbage'));
    return { ok: true };
  }
  private paired_(att: Attempt, t: LastTry, sock: GtvSocket, identity: Identity & { salt: string }): void {
    const rec: GtvRecord = { id: att.id, pairedAt: this.now(), tvKey: sock.peerMark(identity.salt) };
    try {
      // Read again just before the write (rule 3); this device's record replaced, the others as they are.
      this.d.state.set('googletvs', [...this.records().filter((r) => r.id !== att.id), rec]);
    } catch {
      return this.endTry(att, t, 'store_failed');
    }
    this.trace(t)('paired: the TV took the code');
    this.endTry(att, t, 'paired');
  }
  private endTry(att: Attempt, t: LastTry, end: GtvTryEnd): void {
    if (this.attempt !== att) return;
    this.attempt = null;
    if (att.timer) clearTimeout(att.timer);
    att.sock?.close();
    t.end = end;
    t.endedAt = this.now();
    this.saveTry(t);
    this.ends.set(att.id, { end, at: this.now() });
    this.d.log(`Google TV remote: the pairing ended: ${end}`);
  }
  cancel(id: string): { ok: true } {
    const att = this.attempt;
    const t = this.lastTry();
    if (att && att.id === id && t) this.endTry(att, t, 'cancelled');
    return { ok: true };
  }
  /** Forget: the record goes (the TV keeps this Mac in its own list until reset; nothing is sent to it). */
  forget(id: string): { ok: true } | { ok: false; error: 'store_failed' } {
    this.closeRemote(id, 'forgotten', true);
    try {
      this.d.state.set('googletvs', this.records().filter((r) => r.id !== id));
    } catch {
      return { ok: false, error: 'store_failed' };
    }
    this.d.log('Google TV remote: a device was forgotten');
    return { ok: true };
  }

  // ---- the remote ----------------------------------------------------------------------------------------------
  remoteOpen(id: string): { ok: true } | { ok: false; error: 'not_paired' | 'busy' } {
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.attempt?.id === id) return { ok: false, error: 'busy' };
    this.conn(id);
    return { ok: true };
  }
  /**
   * One tap of one key. Taps that come together go one after the other, in the order they came, each sent once.
   * The volume goes through the LG TV of the device's path when it has one (the Streamer's own volume is often fixed).
   */
  async remoteKey(id: string, key: unknown): Promise<{ ok: true; volume?: Vol } | { ok: false; error: string }> {
    if (!isGtvKey(key)) return { ok: false, error: 'bad_key' };
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.attempt?.id === id) return { ok: false, error: 'busy' };
    const vol = this.d.volume;
    if (vol?.has(id) && (key === 'volume_up' || key === 'volume_down' || key === 'mute')) {
      const act = key === 'volume_up' ? 'up' : key === 'volume_down' ? 'down' : { mute: !(vol.level(id)?.muted ?? false) };
      const r = await vol.act(id, act).catch(() => ({ ok: false, error: 'tv_unreachable' }) as const);
      return r.ok ? { ok: true, ...(r.volume ? { volume: r.volume } : {}) } : { ok: false, error: r.error ?? 'tv_unreachable' };
    }
    const what = GTV_KEYS[key];
    return this.send(id, key, (link) => (typeof what === 'number' ? link.press(what) : link.app(what)));
  }
  /** Text for the field open on the TV (its search, most often): 200 signs at most, sent once. */
  async remoteText(id: string, text: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    if (typeof text !== 'string' || !text.trim() || text.length > 200 || /[\u0000-\u001f]/.test(text)) return { ok: false, error: 'bad_text' };
    if (!this.paired(id)) return { ok: false, error: 'not_paired' };
    if (this.attempt?.id === id) return { ok: false, error: 'busy' };
    return this.send(id, 'text', (link) => link.text(text));
  }
  private send(id: string, what: GtvKey | 'text', act: (l: RemoteLink) => boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    const conn = this.conn(id);
    const run = conn.chain.then(async () => {
      const link = await conn.ready;
      // Read again after the wait (rule 3): a remote closed meanwhile sends nothing.
      if (!link || conn.closing || this.remotes.get(id) !== conn) return { ok: false as const, error: conn.failure ?? 'no_connection' };
      this.idle(id, conn);
      const sent = link.open && act(link);
      conn.record.keys[what] = (conn.record.keys[what] ?? 0) + (sent ? 1 : 0);
      if (!sent) conn.record.notSent++;
      this.saveRemote(id, conn);
      if (!sent) {
        this.closeRemote(id, 'the TV closed the connection', true);
        return { ok: false as const, error: 'no_connection' };
      }
      return { ok: true as const };
    });
    conn.chain = run.catch(() => {});
    return run.catch(() => ({ ok: false as const, error: 'no_connection' }));
  }
  remoteClose(id: string): { ok: true } {
    this.closeRemote(id, 'closed by the page', false);
    return { ok: true };
  }
  /** The device's remote connection, made when there is none; its record saved first (rule 1). */
  private conn(id: string): Conn {
    const had = this.remotes.get(id);
    if (had) {
      this.idle(id, had);
      return had;
    }
    const conn: Conn = { record: { openedAt: this.now(), closedAt: null, end: null, keys: {}, notSent: 0, sameKey: null, steps: [] }, ready: Promise.resolve(null), link: null, failure: null, chain: Promise.resolve(), idle: null, closing: false };
    this.remotes.set(id, conn);
    this.saveRemote(id, conn);
    conn.ready = this.connect(id, conn).catch(() => null);
    this.idle(id, conn);
    return conn;
  }
  private idle(id: string, conn: Conn): void {
    if (conn.idle) clearTimeout(conn.idle);
    conn.idle = setTimeout(() => {
      if (this.remotes.get(id) === conn) this.closeRemote(id, 'no key for a minute', false);
    }, this.limits.remoteIdleMs);
    conn.idle.unref?.();
  }
  private async connect(id: string, conn: Conn): Promise<RemoteLink | null> {
    const trace = (l: string) => {
      conn.record.steps.push(l);
      if (conn.record.steps.length > KEPT_STEPS) conn.record.steps.shift();
    };
    const gone = () => conn.closing || this.remotes.get(id) !== conn;
    const fail = (why: 'not_found' | LinkFail) => {
      conn.failure = why;
      trace(`not connected: ${why.replace('_', ' ')}`);
      this.closeRemote(id, 'could not connect', true);
      return null;
    };
    const identity = this.identity();
    if (!identity) return fail('refused');
    // The opening as a whole has a limit too (rule 7).
    const timer = setTimeout(() => !gone() && !conn.link && fail('took_too_long'), this.limits.remoteOpenMs);
    timer.unref?.();
    try {
      const where = await this.d.target(id).catch(() => null);
      if (gone()) return null;
      if (!where) return fail('not_found');
      let sock: GtvSocket;
      try {
        sock = await this.openSock(where.host, REMOTE_PORT, identity);
      } catch (err) {
        return fail(err instanceof LinkError ? err.why : 'no_answer');
      }
      if (gone()) return (sock.close(), null);
      const rec = this.records().find((r) => r.id === id);
      const mark = sock.peerMark(identity.salt);
      conn.record.sameKey = rec?.tvKey && mark ? rec.tvKey === mark : null;
      trace(conn.record.sameKey === null ? 'connected (the key was not compared)' : conn.record.sameKey ? 'connected: the same TV key as at pairing' : 'connected: another TV key than at pairing');
      let link: RemoteLink;
      try {
        link = await RemoteLink.open(sock, this.limits.remoteReadyMs, trace);
      } catch (err) {
        return fail(err instanceof LinkError ? err.why : 'closed');
      }
      if (gone()) return (link.close(), null);
      conn.link = link;
      this.saveRemote(id, conn);
      void link.closed.then(() => {
        if (this.remotes.get(id) === conn && !conn.closing) this.closeRemote(id, 'the TV closed the connection', true);
      });
      return link;
    } finally {
      clearTimeout(timer);
    }
  }
  private closeRemote(id: string, why: string, _hard: boolean): void {
    const conn = this.remotes.get(id);
    if (!conn) return;
    this.remotes.delete(id);
    conn.closing = true;
    if (conn.idle) clearTimeout(conn.idle);
    conn.record.closedAt = this.now();
    conn.record.end = why;
    this.saveRemote(id, conn);
    conn.link?.close();
    // A link still being made is closed when it comes (its `gone()`).
    void conn.ready.then((l) => l?.close()).catch(() => {});
  }
  private saveRemote(id: string, conn: Conn): void {
    try {
      this.d.state.set('googletv.remote', { ...(this.d.state.get<Record<string, RemoteRecord>>('googletv.remote') ?? {}), [id]: { ...conn.record, keys: { ...conn.record.keys }, steps: [...conn.record.steps] } });
    } catch {
      /* the log still says it */
    }
  }
  private openSock(host: string, port: number, id: Identity): Promise<GtvSocket> {
    return (this.d.open ?? ((h, p, i, ms) => GtvSocket.open(h, p, i, ms)))(host, port, id, this.limits.connectMs);
  }
  /** Core stopping: every connection closed, the try ended. */
  stop(): void {
    const att = this.attempt;
    const t = this.lastTry();
    if (att && t) this.endTry(att, t, 'cut by a restart');
    for (const id of [...this.remotes.keys()]) this.closeRemote(id, 'Core stopped', true);
  }

  // ---- the report ----------------------------------------------------------------------------------------------
  /** The report's lines, in fixed words: no device's name, mark, address or key. */
  reportLines(): string[] {
    const recs = this.records();
    const t = this.lastTry();
    const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const remotes = Object.values(this.d.state.get<Record<string, RemoteRecord>>('googletv.remote') ?? {}).filter((r) => r && typeof r.openedAt === 'number');
    const last = remotes.sort((a, b) => b.openedAt - a.openedAt)[0];
    const out = [
      `paired devices: ${recs.length}${recs.length ? ` (the newest since ${at(Math.max(...recs.map((r) => r.pairedAt)))})` : ''}; this Mac's certificate: ${this.identity() ? 'made and kept' : 'not made yet'}`,
      this.attempt ? `a pairing is going on: ${this.attempt.phase}, until ${at(this.attempt.until)}` : 'no pairing going on',
    ];
    if (t) {
      out.push(`the last pairing try: ${at(t.at)}, its last phase ${t.phase}, ended: ${t.end}${t.endedAt ? ` at ${at(t.endedAt)}` : ''}`);
      out.push(...t.steps.map((s) => `  ${s}`));
    }
    if (last) {
      const keys = Object.entries(last.keys).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
      out.push(`the remote, last opened ${at(last.openedAt)}: ${last.closedAt ? `closed (${last.end})` : 'open now'}; keys sent: ${keys}; not sent: ${last.notSent}`);
      out.push(...last.steps.map((s) => `  ${s}`));
    }
    out.push(`remotes open now: ${this.remotes.size}`);
    return out;
  }
}

/** Whether the code fits the keys of this connection (the same test pairFinish makes before sending). */
function pairFitNow(sock: GtvSocket, identity: Identity, code: string): boolean {
  const server = sock.peer();
  return !!server && pairFit(identity, server, code);
}
function pairFit(identity: Identity, server: { n: Buffer; e: Buffer }, code: string): boolean {
  return pairingSecret(rsaNumbers(new crypto.X509Certificate(identity.cert)), server, code) !== null;
}

/** The one remote of this Core (made in server.ts). */
export const googleTvRemote: { instance: GoogleTvRemote | null } = { instance: null };
