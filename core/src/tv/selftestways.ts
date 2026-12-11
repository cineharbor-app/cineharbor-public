/**
 * The self-test's screens and ways (tv/selftest.ts), made from what CineHarbor knows: the LG TVs of Settings → TVs, and
 * the players that reach each one by its "Connected to" path (10.32): Google Cast devices and Apple TVs. A player with
 * no path is a screen of its own, with a word to set its path. Each way is driven through its own machine: Watch on TV
 * (Plex on the LG), `CastVideo`, `AirPlayVideo`, and the Apple TV's Plex by search (`AppleTvPairing.startPlay`): the
 * self-test sends nothing a tap on those could not send.
 */
import type { Read, Screen, ScreenBefore, ScreenNow, ScreenSaved, SessionLine, SoundPart, Target, WayDriver, Why } from './selftest.ts';
import { PLEX_APP_ID } from './lg.ts';
import type { TvRecord } from './records.ts';
import type { ScreenPath } from './screenpath.ts';

type CastLike = {
  play: (device: string, ratingKey: unknown, from: unknown) => { ok: boolean };
  nowList: () => { device: string; ratingKey: string; state: string; positionSec: number | null; at: number }[];
  isRunning: (device: string) => boolean;
  /** `ratingKey`: the title the control is for; another title playing there now is left alone (`other_title`). */
  command: (device: string, action: 'play' | 'pause' | 'seek' | 'stop', value?: unknown, ratingKey?: string) => Promise<{ ok: boolean }>;
  stopPlay: (device: string) => { ok: boolean };
};
type CastVideoLike = CastLike & {
  /** The device's own sound: muted now? (null: no play, or no answer). */
  readMuted: (device: string) => Promise<boolean | null>;
  /** Muted or not: through the play's session, or with no play a connection of its own. Whether it took it. */
  setMuted: (device: string, muted: boolean) => Promise<boolean>;
  subtitlesNow: (device: string) => 'on' | 'off' | 'no_file' | null;
};
type AirPlayLike = Omit<CastLike, 'play'> & {
  /** `knownOnly`: by the box's known way only (airplay-known). */
  play: (device: string, ratingKey: unknown, from: unknown, o?: { knownOnly?: boolean }) => { ok: boolean };
  view: (box: string) => { paired: unknown };
  /** What the box itself last said of the film (its place and when); null: nothing said yet. */
  heardOf?: (box: string) => { state: string; positionSec: number | null; at: number } | null;
  /** Whether the box has a known way and ways a test saw fail: then the self-test plays by that way only. */
  knownOnly?: (box: string) => boolean;
};
type PairingLike = {
  list: () => { boxes: { id: string; name: string | null; paired: boolean; asked: { plex: string } | null; power: { state: string } | null; acting: string | null; act: { at: number; what: string; code: string } | null }[] };
  startPlay: (id: string, item: { ratingKey: string; server: string; kind: 'movie' }) => { ok: boolean };
  remoteKey: (id: string, key: 'play_pause' | 'menu') => Promise<{ ok: boolean }>;
  remoteClose: (id: string) => { ok: boolean };
  startOrder: (id: string, what: 'sleep') => { ok: boolean };
  boxForPlayer: (p: { product?: string; address?: string }) => { id: string } | null;
};

export interface WaysDeps {
  tvs: () => TvRecord[];
  paths: () => Record<string, ScreenPath>;
  /** `form`: what the device is (tv/devices.ts castForm); a tablet or a hub is its own screen, with no path to set. */
  castTvs: () => { key: string; name: string | null; form?: string }[];
  cast: () => CastVideoLike | null;
  airplay: () => AirPlayLike | null;
  pairing: () => PairingLike | null;
  /** Plex's sessions now (the title, the player's id, product and address, state and place); null: no answer. */
  sessions: () => Promise<SessionLine[] | null>;
  /** Plex's server id (for the Apple TV's Plex). */
  serverId: () => Promise<string | null>;
  lg: {
    look: (tv: TvRecord, ms: number) => Promise<{ power: 'on' | 'screen_off' | 'no_answer' | 'not_paired'; app: string | null }>;
    /** Muted now? null: not paired, or no answer. */
    muted: (tv: TvRecord, ms: number) => Promise<boolean | null>;
    setMute: (tv: TvRecord, muted: boolean, ms: number) => Promise<boolean>;
    putBack: (tv: TvRecord, back: { off: boolean; app: string | null }, ms: number) => Promise<boolean>;
    /** Watch on TV's play (from Plex's kept place); throws when it failed; `signal` aborted: it sends nothing more. */
    play: (tvId: string, ratingKey: string, signal: AbortSignal) => Promise<{ woke?: boolean } | void>;
    /** The mini player's commands to the TV's Plex app. */
    control: (playerId: string, action: 'play' | 'pause' | 'seek' | 'stop', value?: unknown) => Promise<unknown>;
    /** The TV's Plex app's own timeline; null: nothing. */
    timeline: (playerId: string) => Promise<{ state: string; time: number } | null>;
  };
  /** The last walk of a player's path to the screen (tv/screenpath.ts): when, and whether it woke the TV. */
  walkOf?: (player: string) => { at: number; steps: { step: string; end: string }[] } | null;
  now?: () => number;
  /** How long the Apple TV is left before its play order is sent once more (tests make it short). */
  atvRetryMs?: number;
}

const ORDER: Target['way'][] = ['lg_plex', 'cast', 'airplay', 'atv_plex'];
const LG_NAME = (t: TvRecord) => t.name || t.friendlyName?.replace(/^\[LG\]\s*/i, '') || t.model || 'LG TV';

/** The screens to choose from: each LG TV with the players connected to it, then each player with no path set. */
export function selfTestScreens(d: WaysDeps): Screen[] {
  const paths = d.paths();
  const casts = d.castTvs();
  const boxes = d.pairing()?.list().boxes ?? [];
  const air = d.airplay();
  const castName = (k: string) => casts.find((c) => c.key === k)?.name || 'Google Cast';
  const boxName = (id: string) => boxes.find((b) => b.id === id)?.name || 'Apple TV';
  const ofPlayer = (key: string): Target[] => {
    if (key.startsWith('cast-')) return [{ device: key, kind: 'cast_tv', way: 'cast', name: castName(key.slice(5)) }];
    const id = key.slice(4);
    const box = boxes.find((b) => b.id === id);
    const out: Target[] = [];
    if (air?.view(id).paired) out.push({ device: key, kind: 'apple_tv', way: 'airplay', name: boxName(id) });
    if (box?.paired && box.asked?.plex === 'yes') out.push({ device: key, kind: 'apple_tv', way: 'atv_plex', name: boxName(id) });
    return out;
  };
  const screens: Screen[] = [];
  for (const tv of d.tvs()) {
    const ways: Target[] = tv.clientKey ? [{ device: `lg-${tv.id}`, kind: 'lg_tv', way: 'lg_plex', name: LG_NAME(tv) }] : [];
    for (const key of Object.keys(paths).sort()) if (paths[key]?.tv === tv.id) ways.push(...ofPlayer(key));
    // The owner's order of the ways: the TV's own Plex, Google Cast, AirPlay, the Apple TV's Plex.
    ways.sort((a, b) => ORDER.indexOf(a.way) - ORDER.indexOf(b.way));
    screens.push({ id: `lg-${tv.id}`, kind: 'lg_tv', name: LG_NAME(tv), ways });
  }
  const players = [...casts.map((c) => `cast-${c.key}`), ...boxes.map((b) => `atv-${b.id}`)];
  for (const key of players) {
    if (paths[key] && d.tvs().some((t) => t.id === paths[key].tv)) continue;
    const ways = ofPlayer(key);
    if (!ways.length) continue;
    // A device that is its own screen (a tablet, a hub) is not "not connected to a TV": it is the screen.
    const own = key.startsWith('cast-') && ['tablet', 'display', 'phone'].includes(casts.find((c) => `cast-${c.key}` === key)?.form ?? '');
    screens.push({ id: key, kind: key.startsWith('cast-') ? 'cast_tv' : 'apple_tv', name: ways[0].name, ways, ...(own ? {} : { noPath: true }) });
  }
  return screens;
}

/** What the LG shows counts as nothing to take over: Plex itself, or its home screen. */
const FREE_APP = (app: string) => app === PLEX_APP_ID || /^com\.webos\.app\.(home|launcher)$/.test(app);

/**
 * What the chosen TV shows now, read without changing it: off, its screen off, Plex or its home screen is `free`; any
 * other app or input is `busy`; on, and it did not say what, `not_known`. A player with no path has no TV to read
 * (and what an Apple TV shows is not known to Core without asking it): `free`.
 */
export async function selfTestScreenNow(d: WaysDeps, screen: Screen): Promise<'free' | 'busy' | 'not_known'> {
  if (!screen.id.startsWith('lg-')) return 'free';
  const tv = d.tvs().find((x) => `lg-${x.id}` === screen.id);
  if (!tv?.clientKey) return 'free';
  const seen = await d.lg.look(tv, 5000);
  if (seen.power !== 'on') return 'free';
  if (!seen.app) return 'not_known';
  return FREE_APP(seen.app) ? 'free' : 'busy';
}

/** How long the first read of the TV may take (its connection, its pairing, the question). */
export const LOOK_MS = 20_000;
/**
 * The Apple TV's play order ended without the film, for a reason that is the box not ready yet (its screen saver, the
 * AirPlay player of the way before still closing, Plex still opening), not the box refusing: said so, and tried once more.
 */
const NOT_READY = new Set(['search_not_open', 'not_typed', 'plex_not_reopened', 'plex_open_choose', 'plex_unconfirmed', 'plex_after_switch', 'search_none', 'sent_not_seen']);
/** Something of the owner's on the box: never played over. */
const BOX_BUSY = new Set(['box_playing', 'box_paused_same', 'not_stopped']);
/** How long the box is left to settle before the one more try. */
export const ATV_RETRY_MS = 10_000;

/** The app of an LG input, as webOS names it in front (`HDMI_4` → `com.webos.app.hdmi4`). */
const inputApp = (input: string | undefined) => (input && /^HDMI_\d$/.test(input) ? `com.webos.app.hdmi${input.slice(5)}` : null);

/** The screen's LG (the TV itself, or the one a player's path leads to): read first, put back at the end. */
function lgGuard(d: WaysDeps, tv: TvRecord | null, viaPath: boolean, input?: string) {
  const tvOf = (id: string) => d.tvs().find((x) => x.id === id) ?? null;
  // What the TV may show for "Turn it off" on the card: the test's own input, or Plex.
  const apps = [PLEX_APP_ID, ...(inputApp(input) ? [inputApp(input)!] : [])];
  return {
    async prepare(): Promise<{ before: ScreenBefore; saved: ScreenSaved | null }> {
      if (!tv?.clientKey) return { before: viaPath ? 'not_known' : 'off_cannot_wake', saved: null };
      // Time for a whole first read: the connection (the TV's address searched for when it moved), the pairing and the
      // question take up to ~19 s on the owner's TVs. A 4 s read said "not known" for TVs that were on (Nov 18 and 19).
      const seen = await d.lg.look(tv, LOOK_MS);
      if (seen.power === 'on') return { before: 'was_on', saved: { tv: { id: tv.id, power: 'on', app: seen.app, apps } } };
      // A TV that said its screen is off was turned on by the test: the card offers to turn it off (never by itself).
      if (seen.power === 'screen_off') return { before: 'woken', saved: { tv: { id: tv.id, power: 'screen_off', app: null, apps } } };
      // No answer: off, or not reached; woken only by Wake-on-LAN (its network card known). Offered to turn off only
      // when the test's own play then says it woke it (`woken_by_test`).
      if (seen.power === 'no_answer') return tv.macs?.length ? { before: 'not_known', saved: { tv: { id: tv.id, power: 'unknown', app: null, apps } } } : { before: 'off_cannot_wake', saved: null };
      return { before: viaPath ? 'not_known' : 'off_cannot_wake', saved: null };
    },
    sound(): SoundPart[] {
      if (!tv?.clientKey) return [];
      return [{ part: 'tv', read: () => d.lg.muted(tv, 10_000), set: (m) => d.lg.setMute(tv, m, 10_000) }];
    },
    /** The TV now: null when it did not answer (or is not paired): nothing is done that minute. */
    async look(): Promise<ScreenNow | null> {
      if (!tv?.clientKey) return null;
      const seen = await d.lg.look(tv, 5000);
      return seen.power === 'on' || seen.power === 'screen_off' ? { power: seen.power, app: seen.power === 'on' ? seen.app : null } : null;
    },
    /** Its app (its input) back when it was on; a TV that was off is never turned off here (the card offers it). */
    async finish(saved: ScreenSaved | null): Promise<boolean | null> {
      const was = saved?.tv;
      const rec = was ? tvOf(was.id) : null;
      if (!was || !rec?.clientKey) return null;
      if (was.power === 'on' && was.app) return d.lg.putBack(rec, { off: false, app: was.app }, 6000);
      return null;
    },
  };
}

const STATES: Record<string, Read['state']> = { playing: 'playing', paused: 'paused', buffering: 'buffering', stopped: 'idle', idle: 'idle' };

/** The driver of one way on one device; null when the machine it needs is not running. */
export function selfTestDriver(d: WaysDeps, t: Target): WayDriver | null {
  const now = d.now ?? Date.now;
  const paths = d.paths();
  const tvById = (id: string) => d.tvs().find((x) => x.id === id) ?? null;
  if (t.way === 'lg_plex') {
    const id = t.device.slice(3);
    const tv = tvById(id);
    if (!tv) return null;
    const g = lgGuard(d, tv, false);
    const pid = () => tvById(id)?.playerId ?? null;
    let woke = false;
    const ctl = (a: 'play' | 'pause' | 'seek' | 'stop', v?: unknown) => {
      const p = pid();
      return p ? d.lg.control(p, a, v).then(() => true, () => false) : Promise.resolve(false);
    };
    return {
      prepare: () => g.prepare(),
      start: (key, signal) =>
        d.lg.play(id, key, signal).then(
          (r) => ((woke = !!(r && r.woke)), true),
          () => false,
        ),
      woke: () => woke,
      look: () => g.look(),
      read: async () => {
        const p = pid();
        if (!p) return null;
        const tl = await d.lg.timeline(p).catch(() => undefined);
        if (tl === undefined) return null;
        if (!tl) return { state: 'none', positionSec: null, at: now(), source: 'device' };
        return { state: STATES[tl.state] ?? 'none', positionSec: tl.time / 1000, at: now(), source: 'device' };
      },
      pause: () => ctl('pause'),
      resume: () => ctl('play'),
      seek: (to) => ctl('seek', Math.round(to * 1000)),
      stop: () => ctl('stop'),
      sound: g.sound(),
      // Plex lists a play by Watch on TV under CineHarbor's own report for the TV (`cineharbor-tv-<player>`, tv/relay.ts),
      // or under the TV's own player when its app reports it itself: either is this play (the Nov 19 run read only the
      // second, and said "Plex does not see it" for a play Plex listed).
      mine: (s) => !!s.playerId && !!pid() && (s.playerId === pid() || s.playerId === `cineharbor-tv-${pid()}`),
      finish: (saved) => g.finish(saved),
    };
  }
  const path = paths[t.device];
  const tv = path ? tvById(path.tv) : null;
  const g = lgGuard(d, tv, true, path?.input);
  // Whether the walk of this play's path (made by the play's own machine) woke the TV: a walk since the start.
  let startedAt = Infinity;
  const pathWoke = () => {
    const w = d.walkOf?.(t.device);
    return !!w && w.at >= startedAt && w.steps.some((x) => x.step === 'tv' && x.end === 'woken');
  };
  // Cast and AirPlay: the play's own machine, read from Core's own following of it (the device's own answers).
  // Every control names the test's own title: a title chosen on the device meanwhile ends the test's play and takes its
  // place (item 1), and that one is the owner's: never read as the test's, paused, moved or stopped by it.
  let title: string | undefined;
  // A play already going on there is somebody's: the test's own would take its place, so the way is not tried.
  let busy = false;
  const direct = (v: CastLike, dev: string, session: string) => ({
    start: async (key: string) => {
      startedAt = now() - 1000;
      title = key;
      busy = v.isRunning(dev);
      return !busy && v.play(dev, key, 'kept').ok;
    },
    failWhy: (): Why | null => (busy ? 'box_busy' : null),
    /** Another title plays on the device now (the test's film was replaced). */
    other: () => !!title && v.nowList().some((x) => x.device === dev && x.ratingKey !== title),
    read: async (): Promise<Read | null> => {
      const n = v.nowList().find((x) => x.device === dev);
      if (n && title && n.ratingKey !== title) return { state: 'idle', positionSec: null, at: now(), source: 'device' as const };
      if (n) return { state: STATES[n.state] ?? 'none', positionSec: n.positionSec, at: n.at, source: 'device' as const };
      return { state: v.isRunning(dev) ? 'buffering' : 'idle', positionSec: null, at: now(), source: 'device' as const };
    },
    pause: async () => (await v.command(dev, 'pause', undefined, title)).ok,
    resume: async () => (await v.command(dev, 'play', undefined, title)).ok,
    seek: async (to: number) => (await v.command(dev, 'seek', Math.round(to * 1000), title)).ok,
    stop: async () => (title ? (await v.command(dev, 'stop', undefined, title)).ok : v.stopPlay(dev).ok),
    mine: (s: SessionLine) => s.playerId === session,
  });
  if (t.way === 'cast') {
    const v = d.cast();
    if (!v) return null;
    const dev = t.device.slice(5);
    return {
      ...direct(v, dev, `cineharbor-cast-${dev}`),
      prepare: () => g.prepare(),
      // The device's own sound off, and the TV's too when the path names it: each part read, saved and put back apart.
      sound: [{ part: 'device', read: () => v.readMuted(dev), set: (m) => v.setMuted(dev, m) } satisfies SoundPart, ...g.sound()],
      subtitles: async () => v.subtitlesNow(dev),
      finish: (saved) => g.finish(saved),
      ...(tv ? { look: () => g.look(), woke: pathWoke } : {}),
    };
  }
  const box = t.device.slice(4);
  if (t.way === 'airplay') {
    const v = d.airplay();
    if (!v) return null;
    // A box with a known way is played by that way only (no fallback to the ways known to fail): its failure is said
    // as that way not playing now, with the word to test the box again (airplay-known).
    let known = false;
    // (The machine's own methods, bound: a class's methods are not copied by a spread.)
    const knownPlay: CastLike = {
      play: (dev, key, from) => v.play(dev, key, from, { knownOnly: true }),
      nowList: () => v.nowList(),
      isRunning: (dev) => v.isRunning(dev),
      command: (dev, action, value, key) => v.command(dev, action, value, key),
      stopPlay: (dev) => v.stopPlay(dev),
    };
    const base = direct(knownPlay, box, `cineharbor-airplay-${box}`);
    return {
      ...base,
      // The box's own words (its place and when it said it): a film queued by the play queue says its place on its
      // event channel now and then, and Core's look in between only guesses it from the time since; a jump Core asked
      // is not a place the box said. Without them (an older machine), as the mini player shows it.
      read: async (): Promise<Read | null> => {
        const h = v.heardOf?.(box);
        if (h === undefined || base.other()) return base.read();
        if (h) return { state: STATES[h.state] ?? 'none', positionSec: h.positionSec, at: h.at, source: 'device' };
        return { state: v.isRunning(box) ? 'buffering' : 'idle', positionSec: null, at: now(), source: 'device' };
      },
      start: async (key: string) => ((known = v.knownOnly?.(box) ?? false), base.start(key)),
      failWhy: () => base.failWhy() ?? (known ? 'known_way_failed' : null),
      prepare: () => g.prepare(),
      sound: g.sound(),
      finish: (saved) => g.finish(saved),
      ...(tv ? { look: () => g.look(), woke: pathWoke } : {}),
    };
  }
  // Plex on the Apple TV, reached by its Search: the box's own state is not read by Core; Plex's sessions say it.
  const p = d.pairing();
  if (!p) return null;
  const mine = (s: SessionLine) => p.boxForPlayer({ product: s.product, address: s.address })?.id === box;
  // How the box's play order ended (its fixed code): the start's reason when it did not play.
  let code: string | null = null;
  /** One play order, waited for to its end (the box's remote keys are refused while the order holds it). */
  const order = async (key: string, server: string, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted || !p.startPlay(box, { ratingKey: key, server, kind: 'movie' }).ok) return false;
    // The order is held from the tap on (`acting`); its end is the one said once it lets go.
    for (;;) {
      const b = p.list().boxes.find((x) => x.id === box);
      if (!b?.acting) {
        code = b?.act?.what === 'play' ? b.act.code : null;
        return code === 'playing';
      }
      if (signal.aborted) return false;
      await new Promise((r) => setTimeout(r, 200).unref?.());
    }
  };
  return {
    prepare: async () => {
      const asleep = p.list().boxes.find((b) => b.id === box)?.power?.state === 'asleep';
      const lg = await g.prepare();
      if (lg.before === 'off_cannot_wake') return lg;
      // The box asleep is woken by the play's own order; put back to sleep at the end (also after a restart: saved).
      return { before: asleep && lg.before !== 'woken' ? 'woken' : lg.before, saved: { ...(lg.saved ?? {}), box: { id: box, asleep } } };
    },
    // The box's play order (Plex opened, the title found by its Search, Play): waited for to its end, so that the
    // remote's keys that follow are not refused while the order still holds the box.
    start: async (key, signal) => {
      startedAt = now() - 1000;
      code = null;
      const server = await d.serverId();
      if (!server) return false;
      if (await order(key, server, signal)) return true;
      // Not ready (Nov 19: "the search field of plex did not open" one second after the AirPlay way on the same box
      // ended): the box is left a moment, and the order is sent once more, as a second tap would.
      if (!code || !NOT_READY.has(code) || signal.aborted) return false;
      await new Promise((r) => setTimeout(r, d.atvRetryMs ?? ATV_RETRY_MS).unref?.());
      return !signal.aborted && (await order(key, server, signal));
    },
    failWhy: () => (code && NOT_READY.has(code) ? 'box_not_ready' : code && BOX_BUSY.has(code) ? 'box_busy' : code === 'order_unanswered' ? 'no_answer' : null),
    read: async () => {
      const list = await d.sessions();
      if (!list) return null;
      const s = list.find((x) => mine(x));
      if (!s) return { state: 'none', positionSec: null, at: now(), source: 'plex' };
      return { state: STATES[s.state ?? ''] ?? 'none', positionSec: typeof s.viewOffsetMs === 'number' ? s.viewOffsetMs / 1000 : null, at: now(), source: 'plex' };
    },
    pause: async () => (await p.remoteKey(box, 'play_pause')).ok,
    resume: async () => (await p.remoteKey(box, 'play_pause')).ok,
    // Plex's player on the box stops on the remote's Back (Menu).
    stop: async () => {
      const ok = (await p.remoteKey(box, 'menu')).ok;
      // Also after a restart (the run said as cut), the remote's connection is not left open.
      p.remoteClose(box);
      return ok;
    },
    sound: g.sound(),
    ...(tv ? { look: () => g.look(), woke: pathWoke } : {}),
    mine,
    finish: async (saved) => {
      // The remote's connection the test opened is closed (a connection left open keeps the box's session).
      p.remoteClose(box);
      // The TV by its own state before (the box's sleep is said apart): never turned off when it was on.
      const tvBack = await g.finish(saved);
      if (!saved?.box?.asleep) return tvBack;
      const slept = p.startOrder(box, 'sleep').ok;
      return tvBack === false ? false : slept;
    },
  };
}

/**
 * The owner's "Turn it off" for a TV the test turned on: only while it shows one of `apps` (the test's input, or Plex),
 * as the Cast mini player checks before it acts on a TV. Its screen already off counts as off.
 */
export async function selfTestTurnOff(d: Pick<WaysDeps, 'tvs' | 'lg'>, tvId: string, apps: string[]): Promise<'off' | 'showing_other' | 'no_answer'> {
  const tv = d.tvs().find((x) => x.id === tvId);
  if (!tv?.clientKey) return 'no_answer';
  const now = await d.lg.look(tv, 5000);
  if (now.power === 'screen_off') return 'off';
  if (now.power !== 'on') return 'no_answer';
  if (!now.app || !apps.includes(now.app)) return 'showing_other';
  return (await d.lg.putBack(tv, { off: true, app: null }, 6000)) ? 'off' : 'no_answer';
}

/** Plex's `/status/sessions` read into lines (the title, the player's id, product, address, state and place). */
export function sessionLines(r: unknown): SessionLine[] {
  type M = { ratingKey?: unknown; viewOffset?: unknown; Session?: { id?: unknown }; Player?: { machineIdentifier?: unknown; product?: unknown; address?: unknown; state?: unknown } };
  const list = (r as { MediaContainer?: { Metadata?: M[] } } | null)?.MediaContainer?.Metadata;
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && m.ratingKey != null)
    .map((m) => ({
      ratingKey: String(m.ratingKey),
      ...(typeof m.Player?.machineIdentifier === 'string' ? { playerId: m.Player.machineIdentifier } : {}),
      ...(typeof m.Player?.product === 'string' ? { product: m.Player.product } : {}),
      ...(typeof m.Player?.address === 'string' ? { address: m.Player.address } : {}),
      ...(typeof m.Player?.state === 'string' ? { state: m.Player.state } : {}),
      ...(typeof m.viewOffset === 'number' ? { viewOffsetMs: m.viewOffset } : {}),
      ...(typeof m.Session?.id === 'string' && m.Session.id ? { session: m.Session.id } : {}),
    }));
}
