/**
 * The path to the screen (screen-path-1): how a player reaches the TV's screen. In the owner's living room a Google TV
 * Streamer and an Apple TV go through an HDMI switcher (one that passes no HDMI-CEC) into one input of an LG TV, so
 * the TV stays on the wrong source when a player wakes. Settings keeps, per player (an Apple TV by its card's key, a
 * Google Cast device by its list key; never an address): which LG TV, which of its inputs (by the TV's own id, with
 * its label as the TV said it), and optionally which switcher and port.
 *
 * Before a play on that player (and the Apple TV card's Wake and Open Plex), the path is walked: the TV turned on
 * (as Watch on TV turns it on), its input chosen (`ssap://tv/switchInput`), then the switcher's step (its driver; by
 * hand: the line under the watch button says the port). Each step has its own limit; a failed step is said and the
 * walk goes on, and so does the play. One walk per player at a time (a second asks the same one). The last walk of
 * each player is kept in fixed words for the page's line and the report.
 */
import crypto from 'node:crypto';
import { driverOf, type SwitchEnd, type SwitcherDriver, type SwitcherRecord } from './switchers.ts';
import type { InputsRead, InputsWhy } from './lgpath.ts';

export interface ScreenPath {
  /** The LG TV's id (Settings → TVs). */
  tv: string;
  /** The input's id as the TV names it ("HDMI_4"), and its label as the TV showed it. */
  input: string;
  inputLabel: string;
  /** Chosen by hand (HDMI 1 to 4, LG's own ids) when the TV could not be read; switched to by its id all the same. */
  byHand?: true;
  switcher?: { id: string; port: number };
}
export type TvEnd = 'on' | 'woken' | 'not_paired' | 'unreachable' | 'took_too_long';
export type WalkStep = { step: 'tv'; end: TvEnd } | { step: 'input'; end: 'switched' | 'failed' | 'not_tried' | 'took_too_long' } | { step: 'switcher'; end: SwitchEnd | 'took_too_long' };
export interface Walk {
  at: number;
  ms: number;
  steps: WalkStep[];
  /** The switcher port of the path, for the line ("Set the switcher to port N"). */
  port?: number;
}
export interface PathDeps {
  state: { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };
  /** The LG TVs CineHarbor knows (Settings → TVs). */
  tvs: () => { id: string; name: string }[];
  lg: {
    turnOn: (tv: string, limitMs: number) => Promise<TvEnd>;
    inputs: (tv: string, limitMs: number) => Promise<InputsRead>;
    switchInput: (tv: string, input: string, limitMs: number) => Promise<boolean>;
    /** What the TV shows now for an input (lgShowsInput): its input, another, off, or null (could not tell). */
    shows?: (tv: string, input: string, limitMs: number) => Promise<'input' | 'other' | 'off' | null>;
  };
  driver?: (rec: SwitcherRecord) => SwitcherDriver;
  now?: () => number;
  /** For the report: per LG TV, whether its saved address is the one the last search found (tv/lgaddress.ts). */
  addressLines?: () => string[];
  /**
   * Whether a player is its own screen (a Google Cast tablet or hub, by its model in Devices at home): it has no path.
   * A path saved for it before is kept as it was but ignored: never walked, never shown, never used to turn a TV off.
   */
  ownScreen?: (device: string) => boolean;
}

const DEVICE = /^(atv|cast)-[0-9a-f]{12}$/;
const INPUT = /^[A-Za-z0-9_.:-]{1,40}$/;
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

export class ScreenPaths {
  // A read has room for a search for the TV at a new address and a second try there (tv/lgaddress.ts).
  /** Counts every save of a path or of a switcher: what was learned of a path (tv/pathvolume.ts) holds only until then. */
  saves = 0;
  limits = { tvMs: 35_000, inputMs: 8000, readMs: 12_000, switcherMs: 3000 };
  private walking = new Map<string, Promise<Walk | null>>();
  private now: () => number;
  constructor(private d: PathDeps) {
    this.now = d.now ?? Date.now;
  }

  /** The LG TVs a path can lead to (Settings → TVs): id and name, for the page. */
  tvs(): { id: string; name: string }[] {
    return this.d.tvs();
  }
  /** The paths in use: every saved one but those of a player that is its own screen (kept, ignored). */
  paths(): Record<string, ScreenPath> {
    const all = this.stored();
    if (!this.d.ownScreen) return all;
    return Object.fromEntries(Object.entries(all).filter(([k]) => !this.isOwnScreen(k)));
  }
  /** Every saved path as it is stored: what a save or a removal writes back (one owner: nothing else is dropped). */
  private stored(): Record<string, ScreenPath> {
    const p = this.d.state.get<Record<string, ScreenPath>>('screen.paths');
    return p && typeof p === 'object' ? p : {};
  }
  private isOwnScreen(device: string): boolean {
    try {
      return !!this.d.ownScreen?.(device);
    } catch {
      return false;
    }
  }
  /** How many saved paths are ignored now, for the report. */
  ignored(): number {
    return Object.keys(this.stored()).length - Object.keys(this.paths()).length;
  }
  switchers(): SwitcherRecord[] {
    const s = this.d.state.get<SwitcherRecord[]>('screen.switchers');
    return Array.isArray(s) ? s : [];
  }
  walks(): Record<string, Walk> {
    const w = this.d.state.get<Record<string, Walk>>('screen.walks');
    return w && typeof w === 'object' ? w : {};
  }
  portWalks(): Record<string, Walk> {
    const w = this.d.state.get<Record<string, Walk>>('screen.portWalks');
    return w && typeof w === 'object' ? w : {};
  }
  /**
   * What the screen of a player's path shows now, for "Turn off the TV" from the mini player: the TV first (its input,
   * another input or app, off, or could not tell), then a switcher that can be read (its port now against the path's).
   * A switcher set by hand cannot be read, and is taken as set as the path says. No path: could not tell.
   */
  async shows(device: string): Promise<'input' | 'other' | 'off' | 'unknown'> {
    const path = this.paths()[device];
    if (!path || !this.d.lg.shows) return 'unknown';
    const tv = await this.d.lg.shows(path.tv, path.input, Math.min(4000, this.limits.inputMs)).catch(() => null);
    if (tv !== 'input') return tv ?? 'unknown';
    const sw = path.switcher ? this.switchers().find((x) => x.id === path.switcher!.id) : undefined;
    if (!sw) return 'input';
    const driver = (this.d.driver ?? driverOf)(sw);
    if (!driver.port) return 'input';
    const now = await driver.port(this.limits.switcherMs).catch(() => null);
    return now === null ? 'unknown' : now === path.switcher!.port ? 'input' : 'other';
  }
  lastWalk(device: string): Walk | null {
    return this.walks()[device] ?? null;
  }

  set(device: string, b: { tv?: unknown; input?: unknown; inputLabel?: unknown; byHand?: unknown; switcher?: unknown; port?: unknown }): { ok: true } | { ok: false; error: 'bad_device' | 'own_screen' | 'tv_unknown' | 'bad_input' | 'switcher_unknown' | 'bad_port' } {
    if (!DEVICE.test(device)) return { ok: false, error: 'bad_device' };
    if (this.isOwnScreen(device)) return { ok: false, error: 'own_screen' };
    if (typeof b.tv !== 'string' || !this.d.tvs().some((t) => t.id === b.tv)) return { ok: false, error: 'tv_unknown' };
    if (typeof b.input !== 'string' || !INPUT.test(b.input)) return { ok: false, error: 'bad_input' };
    const path: ScreenPath = { tv: b.tv, input: b.input, inputLabel: clean(b.inputLabel, 40) || b.input, ...(b.byHand === true ? { byHand: true as const } : {}) };
    if (b.switcher !== undefined && b.switcher !== null && b.switcher !== '') {
      const sw = this.switchers().find((s) => s.id === b.switcher);
      if (!sw) return { ok: false, error: 'switcher_unknown' };
      if (typeof b.port !== 'number' || !Number.isInteger(b.port) || b.port < 1 || b.port > sw.ports) return { ok: false, error: 'bad_port' };
      path.switcher = { id: sw.id, port: b.port };
    }
    this.d.state.set('screen.paths', { ...this.stored(), [device]: path });
    this.saves++;
    return { ok: true };
  }
  remove(device: string): { ok: boolean } {
    const all = { ...this.stored() };
    delete all[device];
    this.d.state.set('screen.paths', all);
    this.saves++;
    return { ok: true };
  }

  addSwitcher(b: { name?: unknown; kind?: unknown; ports?: unknown; host?: unknown; tcpPort?: unknown; tv?: unknown; input?: unknown; inputLabel?: unknown; byHand?: unknown }): { ok: true; id: string } | { ok: false; error: 'bad_switcher' | 'tv_unknown' | 'bad_input' } {
    const name = clean(b.name, 40);
    const kind = b.kind === 'aten_vs' ? 'aten_vs' : b.kind === 'manual' ? 'manual' : null;
    const ports = typeof b.ports === 'number' && Number.isInteger(b.ports) && b.ports >= 2 && b.ports <= 16 ? b.ports : 8;
    if (!name || !kind) return { ok: false, error: 'bad_switcher' };
    const host = typeof b.host === 'string' && /^[A-Za-z0-9.:-]{1,80}$/.test(b.host.trim()) ? b.host.trim() : undefined;
    const tcpPort = typeof b.tcpPort === 'number' && Number.isInteger(b.tcpPort) && b.tcpPort > 0 && b.tcpPort < 65536 ? b.tcpPort : undefined;
    const feeds = this.feeds(b);
    if ('error' in feeds) return feeds;
    const rec: SwitcherRecord = { id: crypto.randomBytes(6).toString('hex'), name, kind, ports, ...(kind === 'aten_vs' && host && tcpPort ? { host, tcpPort } : {}), ...feeds.v };
    this.d.state.set('screen.switchers', [...this.switchers(), rec]);
    return { ok: true, id: rec.id };
  }
  /** The TV and input a switcher feeds, as given (none: none); a TV not known or an input of another shape refused. */
  private feeds(b: { tv?: unknown; input?: unknown; inputLabel?: unknown; byHand?: unknown }): { v: Partial<SwitcherRecord> } | { ok: false; error: 'tv_unknown' | 'bad_input' } {
    if (b.tv === undefined || b.tv === null || b.tv === '') return { v: {} };
    if (typeof b.tv !== 'string' || !this.d.tvs().some((t) => t.id === b.tv)) return { ok: false, error: 'tv_unknown' };
    if (typeof b.input !== 'string' || !INPUT.test(b.input)) return { ok: false, error: 'bad_input' };
    return { v: { tv: b.tv, input: b.input, inputLabel: clean(b.inputLabel, 40) || b.input, ...(b.byHand === true ? { inputByHand: true as const } : {}) } };
  }
  /** A switcher's name, adapter, or the TV and input it feeds, changed. */
  updateSwitcher(id: string, b: { name?: unknown; host?: unknown; tcpPort?: unknown; tv?: unknown; input?: unknown; inputLabel?: unknown; byHand?: unknown }): { ok: true } | { ok: false; error: 'switcher_unknown' | 'tv_unknown' | 'bad_input' | 'bad_switcher' } {
    const list = this.switchers();
    const s = list.find((x) => x.id === id);
    if (!s) return { ok: false, error: 'switcher_unknown' };
    const next: SwitcherRecord = { ...s };
    if (b.name !== undefined) {
      const name = clean(b.name, 40);
      if (!name) return { ok: false, error: 'bad_switcher' };
      next.name = name;
    }
    if (b.tv !== undefined || b.input !== undefined) {
      // A new input alone keeps the TV it feeds.
      const feeds = this.feeds({ tv: b.tv === undefined ? s.tv : b.tv, input: b.input === undefined ? s.input : b.input, inputLabel: b.inputLabel ?? (b.input === undefined ? s.inputLabel : undefined), byHand: b.input === undefined ? s.inputByHand : b.byHand });
      if ('error' in feeds) return feeds;
      delete next.tv;
      delete next.input;
      delete next.inputLabel;
      delete next.inputByHand;
      Object.assign(next, feeds.v);
    }
    if (b.host !== undefined || b.tcpPort !== undefined) {
      const host = typeof b.host === 'string' && /^[A-Za-z0-9.:-]{1,80}$/.test(b.host.trim()) ? b.host.trim() : undefined;
      const tcpPort = typeof b.tcpPort === 'number' && Number.isInteger(b.tcpPort) && b.tcpPort > 0 && b.tcpPort < 65536 ? b.tcpPort : undefined;
      delete next.host;
      delete next.tcpPort;
      if (next.kind === 'aten_vs' && host && tcpPort) Object.assign(next, { host, tcpPort });
    }
    this.d.state.set('screen.switchers', list.map((x) => (x.id === id ? next : x)));
    this.saves++;
    return { ok: true };
  }
  /** A port named with the device on it (free text), and linked to a known player when it is one; an empty name clears it. */
  namePort(id: string, port: number, b: { name?: unknown; device?: unknown }): { ok: true } | { ok: false; error: 'switcher_unknown' | 'bad_port' | 'bad_device' } {
    const list = this.switchers();
    const s = list.find((x) => x.id === id);
    if (!s) return { ok: false, error: 'switcher_unknown' };
    if (!Number.isInteger(port) || port < 1 || port > s.ports) return { ok: false, error: 'bad_port' };
    if (b.device !== undefined && b.device !== null && b.device !== '' && (typeof b.device !== 'string' || !DEVICE.test(b.device))) return { ok: false, error: 'bad_device' };
    const names = { ...(s.portNames ?? {}) };
    const name = clean(b.name, 40);
    if (!name) delete names[port];
    else names[port] = { name, ...(typeof b.device === 'string' && b.device ? { device: b.device } : {}) };
    this.d.state.set('screen.switchers', list.map((x) => (x.id === id ? { ...s, portNames: names } : x)));
    return { ok: true };
  }

  /**
   * The switcher's remote: a tap on a port. The TV turned on, turned to the switcher's input, the switcher to that
   * port; in the background (answered at once), each step kept for the card's line. One walk at a time per TV: a tap
   * while the TV is walked is told so.
   */
  pressPort(id: string, port: number): { ok: true; since: number } | { ok: false; error: 'switcher_unknown' | 'bad_port' | 'no_tv' | 'busy' } {
    const s = this.switchers().find((x) => x.id === id);
    if (!s) return { ok: false, error: 'switcher_unknown' };
    if (!Number.isInteger(port) || port < 1 || port > s.ports) return { ok: false, error: 'bad_port' };
    if (!s.tv || !s.input) return { ok: false, error: 'no_tv' };
    if (this.tvBusy.has(s.tv)) return { ok: false, error: 'busy' };
    const since = this.now();
    const tv = s.tv;
    const input = s.input;
    this.onTv(tv, async () => {
      const walk = await this.steps({ tv, input, inputLabel: s.inputLabel ?? input, switcher: { id, port } });
      try {
        this.d.state.set('screen.portWalks', { ...(this.d.state.get<Record<string, Walk>>('screen.portWalks') ?? {}), [id]: walk });
      } catch {
        /* the line says nothing new */
      }
      return walk;
    }).catch(() => {});
    return { ok: true, since };
  }
  /** The last tap of a switcher's port, and how its steps ended. */
  portWalk(id: string): Walk | null {
    return (this.d.state.get<Record<string, Walk>>('screen.portWalks') ?? {})[id] ?? null;
  }
  /** One walk at a time per TV: each waits for the one before it on the same TV (each is bounded by its steps' limits). */
  private tvBusy = new Map<string, Promise<unknown>>();
  private onTv<T>(tv: string, fn: () => Promise<T>): Promise<T> {
    const before = this.tvBusy.get(tv) ?? Promise.resolve();
    const run = before.catch(() => {}).then(fn);
    const mine = run.finally(() => {
      if (this.tvBusy.get(tv) === mine) this.tvBusy.delete(tv);
    });
    this.tvBusy.set(tv, mine);
    return run;
  }
  /** A switcher removed; the paths through it go on without a switcher step. */
  removeSwitcher(id: string): { ok: boolean } {
    this.d.state.set('screen.switchers', this.switchers().filter((s) => s.id !== id));
    const all = this.stored();
    for (const [k, p] of Object.entries(all)) if (p.switcher?.id === id) all[k] = { tv: p.tv, input: p.input, inputLabel: p.inputLabel, ...(p.byHand ? { byHand: true as const } : {}) };
    this.d.state.set('screen.paths', all);
    this.saves++;
    return { ok: true };
  }

  /**
   * The TV's inputs as it lists them now (14 s at most), or why not. One read per TV at a time: a second tap shares the
   * one under way (rule 4). How the last read ended is kept in fixed words for the report.
   */
  inputs(tv: string): Promise<InputsRead | { ok: false; why: 'tv_unknown' }> {
    if (!this.d.tvs().some((t) => t.id === tv)) return Promise.resolve({ ok: false, why: 'tv_unknown' });
    const running = this.reading.get(tv);
    if (running) return running;
    const run = this.readNow(tv).finally(() => this.reading.delete(tv));
    this.reading.set(tv, run);
    return run;
  }
  private reading = new Map<string, Promise<InputsRead>>();
  private async readNow(tv: string): Promise<InputsRead> {
    const r: InputsRead = await within(this.d.lg.inputs(tv, this.limits.readMs), this.limits.readMs + 2000, { ok: false, why: 'no_reply' } as const);
    const end: InputsRead = r.ok ? { ok: true, inputs: r.inputs.filter((i) => INPUT.test(i.id)).map((i) => ({ id: i.id, label: clean(i.label, 40) || i.id })) } : r;
    try {
      this.d.state.set('screen.lastRead', { at: this.now(), end: end.ok ? 'read' : end.why, n: end.ok ? end.inputs.length : 0 });
    } catch {
      /* the answer goes out all the same */
    }
    return end;
  }
  /** The LG TVs' addresses in fixed words, for the report (none when not wired). */
  addressLines(): string[] {
    try {
      return this.d.addressLines?.() ?? [];
    } catch {
      return [];
    }
  }
  lastRead(): { at: number; end: 'read' | InputsWhy; n: number } | null {
    return this.d.state.get<{ at: number; end: 'read' | InputsWhy; n: number }>('screen.lastRead');
  }

  /** The walk before a play on this player; null when it has no path. One at a time per player. */
  walk(device: string): Promise<Walk | null> {
    const running = this.walking.get(device);
    if (running) return running;
    const p = this.walkNow(device)
      .catch(() => null)
      .finally(() => this.walking.delete(device));
    this.walking.set(device, p);
    return p;
  }
  private async walkNow(device: string): Promise<Walk | null> {
    const path = this.paths()[device];
    if (!path) return null;
    const walk = await this.onTv(path.tv, () => this.steps(path));
    try {
      this.d.state.set('screen.walks', { ...this.walks(), [device]: walk });
      this.d.state.set('screen.lastWalk', { ...walk, kind: device.startsWith('atv-') ? 'atv' : 'cast' });
    } catch {
      /* the play goes on */
    }
    return walk;
  }
  /** The steps of one walk: the TV on, its input, the switcher's port; each within its limit. */
  private async steps(path: ScreenPath): Promise<Walk> {
    const t0 = this.now();
    const steps: WalkStep[] = [];
    const tv = await within(this.d.lg.turnOn(path.tv, this.limits.tvMs), this.limits.tvMs, 'took_too_long' as const);
    steps.push({ step: 'tv', end: tv });
    if (tv === 'unreachable' || tv === 'not_paired') steps.push({ step: 'input', end: 'not_tried' });
    else {
      const ok = await within(this.d.lg.switchInput(path.tv, path.input, this.limits.inputMs), this.limits.inputMs, 'late' as const);
      steps.push({ step: 'input', end: ok === 'late' ? 'took_too_long' : ok ? 'switched' : 'failed' });
    }
    // Read again after the waits (rule 3): a switcher removed meanwhile is not driven.
    const sw = path.switcher ? this.switchers().find((s) => s.id === path.switcher!.id) : undefined;
    if (sw && path.switcher) {
      const driver = (this.d.driver ?? driverOf)(sw);
      const end = await within(driver.switchTo(path.switcher.port, this.limits.switcherMs), this.limits.switcherMs + 500, 'took_too_long' as const);
      steps.push({ step: 'switcher', end });
    }
    return { at: t0, ms: Math.max(0, this.now() - t0), steps, ...(path.switcher ? { port: path.switcher.port } : {}) };
  }
}

function within<T, F>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<F>((r) => (timer = setTimeout(() => r(fallback), ms)))]).finally(() => clearTimeout(timer));
}

const TV_WORDS: Record<string, string> = { on: 'the TV was on', woken: 'the TV woken', not_paired: 'the TV not paired', unreachable: 'the TV not reached', took_too_long: 'the TV took too long' };
const INPUT_WORDS: Record<string, string> = { switched: 'the input switched', failed: 'the input not switched', not_tried: 'the input not tried', took_too_long: 'the input took too long' };
/** Why a TV's inputs were not read, in fixed words (the log and the report). */
export const READ_WORDS: Record<InputsWhy | 'tv_unknown', string> = { not_paired: 'the TV not paired with CineHarbor (no key, or the TV no longer knows it)', unreachable: 'the TV not reached at its address', refused: 'the TV refused the question', no_reply: 'the TV connected but did not answer in time', tv_unknown: 'a TV not in the list' };
const SWITCH_WORDS: Record<string, string> = { switched: 'the switcher switched', manual: 'the switcher by hand (the line says the port)', refused: 'the switcher refused', no_answer: 'the switcher did not answer', unreachable: 'the switcher not reached', took_too_long: 'the switcher took too long' };
export function walkWords(w: Pick<Walk, 'steps'>): string {
  return w.steps.map((s) => (s.step === 'tv' ? TV_WORDS : s.step === 'input' ? INPUT_WORDS : SWITCH_WORDS)[s.end] ?? 'not known').join(', ');
}

/** The report's lines: counts, kinds, and the last walk in fixed words; never a name, label, key or address. */
export function pathReport(p: ScreenPaths): string[] {
  const paths = Object.entries(p.paths());
  const atv = paths.filter(([k]) => k.startsWith('atv-')).length;
  const through = paths.filter(([, v]) => v.switcher).length;
  const sw = p.switchers();
  const last = p.walks();
  const newest = Object.entries(last).sort((a, b) => b[1].at - a[1].at)[0];
  return [
    `paths set: ${atv} Apple TV, ${paths.length - atv} Google Cast device (${through} through a switcher)${((n) => (n ? `; ${n} more kept but ignored (a device that is its own screen)` : ''))(p.ignored())}`,
    `switchers: ${sw.length} (ATEN by its adapter ${sw.filter((s) => s.kind === 'aten_vs' && s.host).length}, by hand ${sw.filter((s) => !(s.kind === 'aten_vs' && s.host)).length})`,
    `named ports: ${sw.reduce((n, s) => n + Object.keys(s.portNames ?? {}).length, 0)}; the last tap of a switcher's port: ${((w) => (w ? walkWords(w) : 'none yet'))(Object.values(p.portWalks()).sort((a, b) => b.at - a.at)[0])}`,
    `the last read of a TV's inputs: ${((r) => (!r ? 'none yet' : `${r.end === 'read' ? `${r.n} inputs read` : (READ_WORDS[r.end] ?? 'not known')}; ${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`))(p.lastRead())}`,
    ...p.addressLines(),
    ...(newest ? [`the last walk (${newest[0].startsWith('atv-') ? 'Apple TV' : 'Google Cast'}): ${walkWords(newest[1])}; ${Math.round(newest[1].ms / 1000)} s, ${new Date(newest[1].at).toISOString().slice(0, 16).replace('T', ' ')} UTC`] : ['the last walk: none yet']),
  ];
}

/** The one instance, for the report. */
export const screenPaths: { instance: ScreenPaths | null } = { instance: null };
