/**
 * The LG TV's remote in Settings (docs/STATE-MACHINES.md 10.35): the buttons of the LG app's remote, on the owner's
 * taps only, through the TV's own webOS connection.
 *
 * Two ways in, both opened from the one control connection Core keeps to the TV (`lgShared`: through `openLg`, so
 * never at a stale address, and the same connection the mini player's volume and power use):
 *  - the TV's "pointer input socket" for the buttons and the touch pad: a second WebSocket whose address the TV gives
 *    when asked (`getPointerInputSocket`), taking lines such as "type:button / name:UP";
 *  - the ssap requests for the rest: turn off, the inputs and the switch to one, the installed apps and the launch of
 *    one, the text for a field open on the TV.
 *
 * THE RULES IT KEEPS
 *  - Each tap is sent once, in the order tapped (one chain per TV), never again by itself: a request that fails is
 *    said as failed, not repeated.
 *  - One pointer socket per TV at a time, closed when the page closes the remote or after a minute without a tap.
 *  - A TV that does not answer has told nothing: it is "off, or not on the network now", never unpaired; Turn on is
 *    offered when its network card's address is known (Wake-on-LAN).
 *  - Only an app or input the TV itself listed is opened (the list read last, kept in memory only).
 */
import WebSocket from 'ws';
import type { LgTv } from './lg.ts';
import type { TvRecord } from './records.ts';
import type { TvEnd } from './screenpath.ts';

/** The page's names for the buttons, and the names the TV's pointer socket takes. */
export const LG_BUTTONS = {
  up: 'UP',
  down: 'DOWN',
  left: 'LEFT',
  right: 'RIGHT',
  ok: 'ENTER',
  back: 'BACK',
  home: 'HOME',
  exit: 'EXIT',
  settings: 'MENU',
  quick: 'QMENU',
  info: 'INFO',
  guide: 'GUIDE',
  red: 'RED',
  green: 'GREEN',
  yellow: 'YELLOW',
  blue: 'BLUE',
  ch_up: 'CHANNELUP',
  ch_down: 'CHANNELDOWN',
  vol_up: 'VOLUMEUP',
  vol_down: 'VOLUMEDOWN',
  mute: 'MUTE',
  play: 'PLAY',
  pause: 'PAUSE',
  stop: 'STOP',
  rewind: 'REWIND',
  ff: 'FASTFORWARD',
  n0: '0',
  n1: '1',
  n2: '2',
  n3: '3',
  n4: '4',
  n5: '5',
  n6: '6',
  n7: '7',
  n8: '8',
  n9: '9',
} as const;
export type LgButton = keyof typeof LG_BUTTONS;
export const isLgButton = (k: unknown): k is LgButton => typeof k === 'string' && Object.hasOwn(LG_BUTTONS, k);

/** The line the pointer socket takes for one button press. */
export const buttonLine = (b: LgButton) => `type:button\nname:${LG_BUTTONS[b]}\n\n`;
/** A move of the touch pad (whole numbers, each side 100 at most a step), a tap, a scroll. */
export const moveLine = (dx: number, dy: number) => `type:move\ndx:${clampStep(dx)}\ndy:${clampStep(dy)}\ndown:0\n\n`;
export const CLICK_LINE = 'type:click\n\n';
export const scrollLine = (dy: number) => `type:scroll\ndx:0\ndy:${clampStep(dy)}\n\n`;
const clampStep = (v: number) => Math.max(-100, Math.min(100, Math.round(Number.isFinite(v) ? v : 0)));

/** Why a tap did not reach the TV, in fixed words the page turns into sentences. */
export type LgRemoteError = 'not_paired' | 'tv_off' | 'refused' | 'no_answer' | 'tv_said_no' | 'bad_key' | 'bad_text' | 'not_listed' | 'no_wake';
export const errorOf = (err: unknown): LgRemoteError => {
  const s = String((err as Error)?.message ?? err);
  if (/tv_not_paired/.test(s)) return 'not_paired';
  if (/tv_pairing_refused/.test(s)) return 'refused';
  if (/tv_unreachable/.test(s)) return 'tv_off';
  if (/tv_error/.test(s)) return 'tv_said_no';
  return 'no_answer';
};

type Sock = Pick<WebSocket, 'send' | 'close' | 'readyState'> & { once(ev: 'close', fn: () => void): unknown };
export interface LgRemoteDeps {
  tv: (id: string) => TvRecord | null;
  /** The kept control connection to the TV (`lgShared`). */
  conn: (tv: TvRecord) => Promise<Pick<LgTv, 'request'>>;
  /** Lets the kept connection go after it failed (`lgDrop`). */
  drop: (id: string) => void;
  /** Opens the pointer socket at the address the TV gave (tests: a stand-in). */
  socket?: (url: string, ms: number) => Promise<Sock>;
  turnOn: (tv: TvRecord, limitMs: number) => Promise<TvEnd>;
  state: { get<T>(key: string): T | null; set(key: string, value: unknown): void };
  log: (m: string) => void;
  now?: () => number;
}
interface Record_ {
  openedAt: number;
  closedAt: number | null;
  end: string | null;
  keys: Record<string, number>;
  failed: Partial<Record<LgRemoteError, number>>;
}
interface Open {
  pointer: Promise<Sock | null> | null;
  chain: Promise<unknown>;
  idle: NodeJS.Timeout | null;
  record: Record_;
  apps: Set<string>;
  inputs: Set<string>;
}

/** The pointer socket opened for real: the TV's own certificate is self-signed, as on its control connection. */
export function openPointer(url: string, ms: number): Promise<Sock> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: ms });
    ws.once('open', () => resolve(ws));
    ws.once('error', (e) => reject(e));
  });
}

export class LgRemote {
  limits = { requestMs: 5000, socketMs: 5000, idleMs: 60_000, turnOnMs: 45_000 };
  private open_ = new Map<string, Open>();
  private now: () => number;
  constructor(private d: LgRemoteDeps) {
    this.now = d.now ?? Date.now;
  }
  openCount(): number {
    return this.open_.size;
  }

  /** At a start: a remote saved as open was cut by the restart (its sockets went with Core). Nothing is sent. */
  recover(): void {
    try {
      const all = this.d.state.get<Record<string, Record_>>('lgremote') ?? {};
      const cut = Object.keys(all).filter((k) => all[k] && all[k].closedAt == null);
      if (cut.length) this.d.state.set('lgremote', { ...all, ...Object.fromEntries(cut.map((k) => [k, { ...all[k], closedAt: this.now(), end: 'cut by a restart' }])) });
    } catch {
      /* again at the next start */
    }
  }

  /**
   * The page shows the remote: the TV is asked whether it is on (its power state, one question), and the pointer
   * socket is made then, so the first tap is quick. Says `tv_off` when the TV does not answer, with whether it can be
   * turned on from here.
   */
  async open(id: string): Promise<{ ok: true; screen: 'on' | 'off' | 'unknown' } | { ok: false; error: LgRemoteError; canWake: boolean }> {
    const tv = this.d.tv(id);
    if (!tv?.clientKey) return { ok: false, error: 'not_paired', canWake: false };
    const o = this.entry(id);
    try {
      const c = await this.d.conn(tv);
      const p = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, this.limits.requestMs).catch(() => null);
      this.pointer(id, o).catch(() => {});
      const st = p?.state ?? '';
      return { ok: true, screen: /active/i.test(st) && !/standby/i.test(st) ? 'on' : /screen off|standby|suspend/i.test(st) ? 'off' : 'unknown' };
    } catch (err) {
      const e = errorOf(err);
      this.count(id, o, null, e);
      return { ok: false, error: e, canWake: !!tv.macs?.length };
    }
  }
  close(id: string, why = 'closed by the page'): { ok: true } {
    const o = this.open_.get(id);
    if (!o) return { ok: true };
    this.open_.delete(id);
    if (o.idle) clearTimeout(o.idle);
    o.record.closedAt = this.now();
    o.record.end = why;
    this.save(id, o);
    void o.pointer?.then((s) => s?.close()).catch(() => {});
    return { ok: true };
  }
  stop(): void {
    for (const id of [...this.open_.keys()]) this.close(id, 'Core stopped');
  }

  /** One button. */
  button(id: string, key: unknown): Promise<{ ok: true } | { ok: false; error: LgRemoteError }> {
    if (!isLgButton(key)) return Promise.resolve({ ok: false, error: 'bad_key' });
    return this.viaPointer(id, key, buttonLine(key));
  }
  /** The touch pad: a move, a tap, or a scroll. */
  pad(id: string, what: { move?: { dx: unknown; dy: unknown }; click?: true; scroll?: unknown }): Promise<{ ok: true } | { ok: false; error: LgRemoteError }> {
    if (what.click) return this.viaPointer(id, 'pad_tap', CLICK_LINE);
    if (what.move) return this.viaPointer(id, 'pad_move', moveLine(Number(what.move.dx), Number(what.move.dy)));
    if (what.scroll !== undefined) return this.viaPointer(id, 'pad_scroll', scrollLine(Number(what.scroll)));
    return Promise.resolve({ ok: false, error: 'bad_key' });
  }
  /** Turn off: one request, never sent again. */
  powerOff(id: string) {
    return this.request(id, 'power_off', 'ssap://system/turnOff', {});
  }
  /** Turn on: Wake-on-LAN, then the TV asked until it answers (lgTurnOn); only when its network card is known. */
  async turnOn(id: string): Promise<{ ok: true; end: TvEnd } | { ok: false; error: LgRemoteError }> {
    const tv = this.d.tv(id);
    if (!tv?.clientKey) return { ok: false, error: 'not_paired' };
    if (!tv.macs?.length) return { ok: false, error: 'no_wake' };
    const end = await this.d.turnOn(tv, this.limits.turnOnMs).catch(() => 'unreachable' as const);
    this.d.log(`LG remote: turn on asked by the owner: ${end}`);
    return end === 'on' || end === 'woken' ? { ok: true, end } : { ok: false, error: 'tv_off' };
  }
  /** The TV's inputs, with its own labels (shown isolated on the page). */
  async inputs(id: string): Promise<{ ok: true; inputs: { id: string; label: string; connected: boolean }[] } | { ok: false; error: LgRemoteError }> {
    const r = await this.request<{ devices?: { id?: unknown; label?: unknown; connected?: unknown }[] }>(id, 'inputs', 'ssap://tv/getExternalInputList', {});
    if (!r.ok) return r;
    const list = (r.answer.devices ?? []).filter((x) => typeof x.id === 'string' && /^[\w.:-]{1,60}$/.test(x.id)).slice(0, 20).map((x) => ({ id: x.id as string, label: typeof x.label === 'string' ? x.label.slice(0, 40) : (x.id as string), connected: x.connected === true }));
    const o = this.open_.get(id);
    if (o) o.inputs = new Set(list.map((x) => x.id));
    return { ok: true, inputs: list };
  }
  async input(id: string, input: unknown) {
    if (typeof input !== 'string' || !this.open_.get(id)?.inputs.has(input)) return { ok: false as const, error: 'not_listed' as const };
    return this.request(id, 'input', 'ssap://tv/switchInput', { inputId: input });
  }
  /** The apps installed on the TV (its launch points), by their own names. */
  async apps(id: string): Promise<{ ok: true; apps: { id: string; title: string }[] } | { ok: false; error: LgRemoteError }> {
    const r = await this.request<{ launchPoints?: { id?: unknown; title?: unknown }[] }>(id, 'apps', 'ssap://com.webos.applicationManager/listLaunchPoints', {});
    if (!r.ok) return r;
    const list = (r.answer.launchPoints ?? []).filter((x) => typeof x.id === 'string' && /^[\w.:-]{1,80}$/.test(x.id)).slice(0, 80).map((x) => ({ id: x.id as string, title: typeof x.title === 'string' ? x.title.slice(0, 40) : (x.id as string) }));
    const o = this.open_.get(id);
    if (o) o.apps = new Set(list.map((x) => x.id));
    return { ok: true, apps: list };
  }
  async launch(id: string, app: unknown) {
    if (typeof app !== 'string' || !this.open_.get(id)?.apps.has(app)) return { ok: false as const, error: 'not_listed' as const };
    return this.request(id, 'app', 'ssap://system.launcher/launch', { id: app });
  }
  /** Text for the field open on the TV (its keyboard must be up), Enter, or one sign deleted. */
  text(id: string, text: unknown) {
    if (typeof text !== 'string' || !text || text.length > 200 || /[\u0000-\u001f]/.test(text)) return Promise.resolve({ ok: false as const, error: 'bad_text' as const });
    return this.request(id, 'text', 'ssap://com.webos.service.ime/insertText', { text, replace: 0 });
  }
  enter(id: string) {
    return this.request(id, 'text_enter', 'ssap://com.webos.service.ime/sendEnterKey', {});
  }
  backspace(id: string) {
    return this.request(id, 'text_delete', 'ssap://com.webos.service.ime/deleteCharacters', { count: 1 });
  }

  // ---- inside ----------------------------------------------------------------------------------------------------
  private entry(id: string): Open {
    let o = this.open_.get(id);
    if (!o) {
      o = { pointer: null, chain: Promise.resolve(), idle: null, record: { openedAt: this.now(), closedAt: null, end: null, keys: {}, failed: {} }, apps: new Set(), inputs: new Set() };
      this.open_.set(id, o);
      // Saved before anything is sent (rule 1): a restart now is said as one.
      this.save(id, o);
    }
    this.idle(id, o);
    return o;
  }
  private idle(id: string, o: Open): void {
    if (o.idle) clearTimeout(o.idle);
    o.idle = setTimeout(() => this.open_.get(id) === o && this.close(id, 'no tap for a minute'), this.limits.idleMs);
    o.idle.unref?.();
  }
  /** The TV's pointer socket: the one open, or a new one at the address the TV gives now. */
  private pointer(id: string, o: Open): Promise<Sock | null> {
    if (o.pointer) return o.pointer;
    const make = async (): Promise<Sock | null> => {
      const tv = this.d.tv(id);
      if (!tv) return null;
      const c = await this.d.conn(tv);
      const r = await c.request<{ socketPath?: unknown }>('ssap://com.webos.service.networkinput/getPointerInputSocket', {}, this.limits.requestMs);
      const url = typeof r.socketPath === 'string' && /^wss?:\/\//.test(r.socketPath) ? r.socketPath : null;
      if (!url) throw new Error('tv_error no pointer socket');
      const s = await (this.d.socket ?? openPointer)(url, this.limits.socketMs);
      // Closed by the TV: the next tap asks for a new one.
      s.once('close', () => {
        if (o.pointer === p) o.pointer = null;
      });
      return s;
    };
    const p: Promise<Sock | null> = make().catch((err) => {
      if (o.pointer === p) o.pointer = null;
      throw err;
    });
    o.pointer = p;
    return p;
  }
  private viaPointer(id: string, name: string, line: string): Promise<{ ok: true } | { ok: false; error: LgRemoteError }> {
    const tv = this.d.tv(id);
    if (!tv?.clientKey) return Promise.resolve({ ok: false, error: 'not_paired' });
    const o = this.entry(id);
    return this.run(o, async () => {
      try {
        const s = await this.pointer(id, o);
        // Read again after the wait (rule 3): a remote closed meanwhile sends nothing.
        if (!s || this.open_.get(id) !== o) return this.count(id, o, null, 'no_answer');
        if (s.readyState !== WebSocket.OPEN) {
          o.pointer = null;
          return this.count(id, o, null, 'no_answer');
        }
        s.send(line);
        return this.count(id, o, name, null);
      } catch (err) {
        if (errorOf(err) !== 'tv_said_no') this.d.drop(id);
        return this.count(id, o, null, errorOf(err));
      }
    });
  }
  private request<T = Record<string, unknown>>(id: string, name: string, uri: string, payload: Record<string, unknown>): Promise<{ ok: true; answer: T } | { ok: false; error: LgRemoteError }> {
    const tv = this.d.tv(id);
    if (!tv?.clientKey) return Promise.resolve({ ok: false, error: 'not_paired' });
    const o = this.entry(id);
    return this.run(o, async () => {
      try {
        const c = await this.d.conn(tv);
        if (this.open_.get(id) !== o) return this.failed(id, o, 'no_answer');
        const answer = await c.request<T>(uri, payload, this.limits.requestMs);
        this.count(id, o, name, null);
        return { ok: true as const, answer };
      } catch (err) {
        // Sent once: a request that failed is said, never sent again. A connection that failed is let go.
        if (errorOf(err) !== 'tv_said_no') this.d.drop(id);
        return this.failed(id, o, errorOf(err));
      }
    });
  }
  private failed(id: string, o: Open, e: LgRemoteError): { ok: false; error: LgRemoteError } {
    this.count(id, o, null, e);
    return { ok: false, error: e };
  }
  private run<T>(o: Open, fn: () => Promise<T>): Promise<T> {
    const r = o.chain.then(fn);
    o.chain = r.catch(() => {});
    return r;
  }
  private count(id: string, o: Open, ok: string | null, err: LgRemoteError | null): { ok: true } | { ok: false; error: LgRemoteError } {
    if (ok) o.record.keys[ok] = (o.record.keys[ok] ?? 0) + 1;
    if (err) o.record.failed[err] = (o.record.failed[err] ?? 0) + 1;
    this.save(id, o);
    return err ? { ok: false, error: err } : { ok: true };
  }
  private save(id: string, o: Open): void {
    try {
      this.d.state.set('lgremote', { ...(this.d.state.get<Record<string, Record_>>('lgremote') ?? {}), [id]: { ...o.record, keys: { ...o.record.keys }, failed: { ...o.record.failed } } });
    } catch {
      /* the log still says it */
    }
  }

  /** The report's lines: by the TV's place in the list (never its name or id), in fixed words. */
  reportLines(order: string[]): string[] {
    const all = this.d.state.get<Record<string, Record_>>('lgremote') ?? {};
    const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const lines = Object.entries(all)
      .filter(([, r]) => r && typeof r.openedAt === 'number')
      .map(([k, r]) => {
        const i = order.indexOf(k);
        const keys = Object.entries(r.keys).map(([n, c]) => `${n} ${c}`).join(', ') || 'none';
        const failed = Object.entries(r.failed).map(([n, c]) => `${n.replace(/_/g, ' ')} ${c}`).join(', ');
        return `LG TV ${i >= 0 ? i + 1 : '(no longer listed)'}: last opened ${at(r.openedAt)}, ${r.closedAt ? `closed (${r.end})` : 'open now'}; sent: ${keys}${failed ? `; not sent: ${failed}` : ''}`;
      });
    return [`remotes open now: ${this.open_.size}`, ...(lines.length ? lines : ['the remote was never opened'])];
  }
}

/** The one LG remote of this Core (made in server.ts). */
export const lgRemote: { instance: LgRemote | null } = { instance: null };
