/**
 * The mini player's controls for a title that plays in Plex on a paired Apple TV (atv-mini; the owner on 0.9.287: "as
 * in the LG, Cast and AirPlay mini players"). Plex cannot command Plex for Apple TV, so every control is the box's own
 * remote key over Companion, on the connection bound to the Plex player that plays (`AppleTvPairing.remoteKey` with
 * the player: a box not proved to be that player gets nothing), and Plex's sessions say what came of it:
 *
 * - Play and Pause: Play/Pause, only when the session is not already so (a toggle pressed twice undoes itself).
 * - Stop: Back closes Plex's player; done once Plex's sessions no longer show this title on the box (a second Back
 *   once). Plex not answering is not "stopped" (rule 6).
 * - Volume: with a path to an LG TV, that LG's volume (tv/pathvolume.ts, only while it shows the path's input); with
 *   none, the remote's volume keys, which the box passes to the TV by HDMI-CEC or IR (they may do nothing): no number.
 * - Turn off the TV: with a path to an LG, as for Google Cast: only while the LG shows the path's input, the play
 *   stopped first, then the LG off. With none, the page asks the Apple TV to sleep through its own order route
 *   (routes/appletv.ts), never from here.
 *
 * - Jumps (item 4): the remote's Left (back) and Right (forward), once per tap, only while Plex's sessions show the title
 *   playing on the box: Plex for Apple TV takes them as its own skip back and skip forward (its settings say how far;
 *   10 s back and 30 s forward unless changed there). Not proved on the owner's box yet: its report shows the keys taken.
 *   Never while it is paused (Left and Right there may move the focus over Plex's buttons) and never a place on the bar
 *   (no key goes to a place).
 * Every order comes from the owner's tap; Stop and Turn off run one at a time per box (a second tap joins the first).
 */
import type { LgVol, VolAct, VolError } from '../pathvolume.ts';
import type { RemoteKey } from './session.ts';
import type { RemotePlayer } from './pairing.ts';

/** One session of Plex for Apple TV, matched to a paired box for certain. */
export interface AtvSession {
  box: string;
  ratingKey: string;
  state: 'playing' | 'paused' | 'buffering';
  player: RemotePlayer;
}
export type AtvAction = 'play' | 'pause' | 'stop' | 'volume' | 'mute' | 'power' | 'skip';
export type AtvError = 'not_playing' | 'not_while_paused' | 'other_title' | 'plex_no_answer' | 'not_stopped' | 'not_here' | 'bad_value' | 'busy' | 'unsure_box' | 'no_connection' | 'refused' | 'no_answer' | 'tv_unreachable' | 'tv_shows_other' | 'tv_not_read' | VolError;
export type AtvResult = { ok: true; note?: 'already_off'; volume?: LgVol } | { ok: false; error: AtvError };

export interface AppleTvMiniDeps {
  /** Plex's sessions of the paired boxes now; null: Plex did not answer. */
  sessions: () => Promise<AtvSession[] | null>;
  /** One tap of a key on the box, bound to that Plex player. */
  key: (box: string, key: RemoteKey, player: RemotePlayer) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** The LG TV of the box's path, by box (tv/pathvolume.ts); none: no path to an LG. */
  lgVolume?: { has: (box: string) => boolean; level: (box: string) => LgVol | null; refresh: (box: string) => void; act: (box: string, act: VolAct) => Promise<{ ok: true; volume: LgVol } | { ok: false; error: VolError }> };
  canTurnOff?: (box: string) => boolean;
  pathShown?: (box: string) => Promise<'input' | 'other' | 'off' | 'unknown'>;
  turnOff?: (box: string) => Promise<boolean>;
}

/** A wait with its limit: past it, the fallback (rule 7). */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      () => (clearTimeout(t), resolve(fallback)),
    );
  });
}
const KEY_ERRORS = ['busy', 'unsure_box', 'no_connection', 'refused', 'no_answer'];

export class AppleTvMini {
  limits = { sessionsMs: 5000, keyMs: 8000, stopMs: 8000, everyMs: 500 };
  /** Stop and Turn off, one at a time per box. */
  private flights = new Map<string, Promise<AtvResult>>();
  constructor(private d: AppleTvMiniDeps) {}

  /** What the mini player offers on this box: volume (the LG's number, or the keys with none), Turn off (the LG, or sleep). */
  view(box: string): { canVolume: true; volume: LgVol | null; volumeKeys: boolean; canPower: true; powerSleep: boolean } {
    const lg = this.d.lgVolume?.has(box) ? this.d.lgVolume : null;
    lg?.refresh(box);
    return { canVolume: true, volume: lg ? lg.level(box) : null, volumeKeys: !lg, canPower: true, powerSleep: !(this.d.canTurnOff?.(box) && this.d.turnOff) };
  }

  /**
   * A control of the mini player for the box `box` as the page names it, on the title `ratingKey` the page shows.
   * Acts only when Plex's sessions show that title on that box now (another: `other_title`).
   */
  async act(box: string, action: string, value: unknown, ratingKey: string | undefined): Promise<AtvResult> {
    if (!['play', 'pause', 'stop', 'volume', 'mute', 'power', 'skip'].includes(action)) return { ok: false, error: 'not_here' };
    if (action === 'skip') return this.skip(box, value, ratingKey);
    // Volume needs no session: a held button sends many taps, each must be quick.
    if (action === 'volume' || action === 'mute') return this.volume(box, action, value);
    if (action === 'stop' || action === 'power') {
      const had = this.flights.get(box);
      if (had) return had;
      const run = (action === 'stop' ? this.stop(box, ratingKey) : this.power(box, ratingKey)).finally(() => this.flights.delete(box));
      this.flights.set(box, run);
      return run;
    }
    const s = await this.session(box, ratingKey);
    if (!s.ok) return s;
    const want = action === 'play' ? 'playing' : 'paused';
    // Already so: a toggle pressed now would undo it.
    if ((s.now.state === 'paused') === (want === 'paused')) return { ok: true };
    return this.press(box, 'play_pause', s.now.player);
  }

  private async session(box: string, ratingKey: string | undefined): Promise<{ ok: true; now: AtvSession } | { ok: false; error: AtvError }> {
    const list = await within(this.d.sessions(), this.limits.sessionsMs, null);
    if (!list) return { ok: false, error: 'plex_no_answer' };
    const now = list.find((x) => x.box === box);
    if (!now) return { ok: false, error: 'not_playing' };
    if (ratingKey && now.ratingKey !== ratingKey) return { ok: false, error: 'other_title' };
    return { ok: true, now };
  }
  private async press(box: string, key: RemoteKey, player: RemotePlayer): Promise<AtvResult> {
    const r = await within(this.d.key(box, key, player), this.limits.keyMs, { ok: false as const, error: 'no_answer' });
    if (r.ok) return { ok: true };
    return { ok: false, error: (KEY_ERRORS.includes(r.error) ? r.error : 'no_answer') as AtvError };
  }
  /** A jump: Left back, Right forward, one key per tap, while the title plays on the box (not paused: see the top). */
  private async skip(box: string, value: unknown, ratingKey: string | undefined): Promise<AtvResult> {
    const n = Number(value);
    if (!Number.isFinite(n) || n === 0) return { ok: false, error: 'bad_value' };
    const s = await this.session(box, ratingKey);
    if (!s.ok) return s;
    if (s.now.state !== 'playing') return { ok: false, error: 'not_while_paused' };
    return this.press(box, n < 0 ? 'left' : 'right', s.now.player);
  }
  /** Back closes Plex's player; Plex's sessions must then show the title gone from the box (a second Back once). */
  private async stop(box: string, ratingKey: string | undefined): Promise<AtvResult> {
    const s = await this.session(box, ratingKey);
    if (!s.ok) return s;
    for (let n = 1; n <= 2; n++) {
      const r = await this.press(box, 'menu', s.now.player);
      if (!r.ok) return r;
      if (await this.gone(box, s.now.ratingKey)) return { ok: true };
    }
    return { ok: false, error: 'not_stopped' };
  }
  /** Whether Plex's sessions stop showing the title on the box within the limit. Plex not answering tells nothing. */
  private async gone(box: string, ratingKey: string): Promise<boolean> {
    const end = Date.now() + this.limits.stopMs;
    for (;;) {
      const list = await within(this.d.sessions(), this.limits.sessionsMs, null);
      if (list && !list.some((x) => x.box === box && x.ratingKey === ratingKey)) return true;
      if (Date.now() >= end) return false;
      await new Promise((r) => setTimeout(r, Math.min(this.limits.everyMs, Math.max(1, end - Date.now()))));
    }
  }
  private async volume(box: string, action: 'volume' | 'mute', value: unknown): Promise<AtvResult> {
    const act: VolAct | null = action === 'mute' ? { mute: value === true } : value === 'up' || value === 'down' ? value : null;
    if (!act) return { ok: false, error: 'bad_value' };
    if (this.d.lgVolume?.has(box)) {
      const r = await this.d.lgVolume.act(box, act);
      return r.ok ? { ok: true, volume: r.volume } : r;
    }
    // No LG on the path: the remote's volume keys (the box passes them on by HDMI-CEC or IR); no mute key to send.
    if (action === 'mute') return { ok: false, error: 'not_here' };
    const s = await this.session(box, undefined);
    if (!s.ok) return s;
    return this.press(box, value === 'up' ? 'volume_up' : 'volume_down', s.now.player);
  }
  /** Turn off the TV by the box's path, as for Google Cast: only while it shows the path's input, the play stopped first. */
  private async power(box: string, ratingKey: string | undefined): Promise<AtvResult> {
    if (!this.d.canTurnOff?.(box) || !this.d.turnOff) return { ok: false, error: 'not_here' };
    const shown = this.d.pathShown ? await within(this.d.pathShown(box), 12_000, 'unknown' as const) : 'unknown';
    if (shown === 'other') return { ok: false, error: 'tv_shows_other' };
    if (shown === 'unknown') return { ok: false, error: 'tv_not_read' };
    const stopped = await this.stop(box, ratingKey);
    // Already off: what the owner asked for is the viewing ended; nothing is sent to the TV.
    if (shown === 'off') return stopped.ok ? { ok: true, note: 'already_off' } : stopped;
    // Not stopped: the TV is left on (the box would go on playing to a dark screen).
    if (!stopped.ok) return stopped;
    const off = await within(this.d.turnOff(box), 15_000, false);
    return off ? { ok: true } : { ok: false, error: 'tv_unreachable' };
  }
}

/** The one instance, for the mini player's list and its controls. */
export const appleTvMini: { instance: AppleTvMini | null } = { instance: null };
