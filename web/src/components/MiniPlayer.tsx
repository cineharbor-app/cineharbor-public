import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { convertingLine } from '../converting.ts';
import { useLocation, useNavigate, type To } from 'react-router-dom';
import { askConfirm } from './ConfirmDialog.tsx';
import { showToast } from './Toast.tsx';
import { appBridge, lookAgainDue, lookWithLimit } from '../app/androidApp.ts';
import { PRESS_LIMIT_MS, pressAllowed, QUICK_PRESSES } from '../pollflight.ts';
import Sheet, { lockScroll, useSheetClose } from './Sheet.tsx';
import AppleTvRemote from './AppleTvRemote.tsx';
import { GoogleTvKeys } from './GoogleTvRemote.tsx';
import { overlays, type Overlay } from '../overlayback.ts';
import StopAndRemove, { type StopRemoveDone } from './StopAndRemove.tsx';
import PhoneSound, { type PhoneSoundView } from './PhoneSound.tsx';
import { lineInControls } from '../stopremove.ts';
import { libraryChanged, setNowPlaying, useOpenPlayer } from '../nowplaying.ts';

interface Track {
  id: number;
  label: string;
  selected: boolean;
}
interface NowPlaying {
  player: string;
  /** The paired Apple TV this plays on, when Core matched it for certain: then a Remote button is offered. */
  appleTv?: string;
  /** That Apple TV's name, as its card shows it: the remote's title names the box the keys go to. */
  appleTvName?: string;
  /** Plex cannot control this player (Plex for Apple TV): the Apple TV's remote is its only control. */
  remoteOnly?: boolean;
  /** A play by Google Cast on a Google TV Streamer paired with its remote in Settings: its mark (a Remote button). */
  googleTv?: string;
  /** A play CineHarbor follows itself, by Google Cast or straight on an Apple TV (core/src/tv/directnow.ts): Pause,
   * Play, jumps, Stop, its subtitle files and sounds when it has more than one, its volume and "Turn off the TV" when
   * Core offers them. `atv`: a title in Plex on a paired Apple TV, steered by the box's own keys (core/src/tv/appletv/mini.ts):
   * Play/Pause, Stop, volume and "Turn off the TV"; no jumps. */
  via?: 'cast' | 'airplay' | 'atv';
  /** `atv` with no LG on the box's path: the volume is the remote's keys (no number, no mute). */
  volumeKeys?: boolean;
  /** `atv`, or `airplay` on a box paired for its remote, with no LG on the box's path: "Turn off the TV" puts the Apple
   * TV to sleep, by its own order route (an AirPlay film is stopped first). */
  powerSleep?: boolean;
  tv: string;
  name: string;
  ratingKey: string;
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  thumb: string | null;
  state: 'playing' | 'paused' | 'buffering';
  time: number;
  duration: number;
  at: number;
  subtitles: Track[];
  audio: Track[];
  canVolume: boolean;
  canPower: boolean;
  hasNext: boolean;
  hasPrev?: boolean;
  resumingTo?: number | null;
  autoNext?: boolean;
  volume?: { level: number; muted: boolean } | null;
  /** A play by Google Cast whose device's own volume is fixed, with no LG TV to change it on: a line says so. */
  volumeFixed?: boolean;
  /** This app's page for it (the film's, or the show's at that episode); null when the library does not hold it. */
  href?: string | null;
  /** Plex converts the video; `slow`: the Mac barely keeps up; `burn`: subtitles drawn into the picture; `sound` with `video` false: only the sound is converted (core/src/tv/converting.ts). Null: nothing to say. */
  converting?: { video: boolean; slow: boolean; burn?: boolean; sound?: boolean; light?: boolean } | null;
  /** Sound on the phone (core/src/tv/phonesound.ts): offered for a play whose way carries it, with its phase when on. */
  phoneSound?: PhoneSoundView;
}

/** 1:02:03 / 4:05 */
export function fmtTime(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * The mini player's share of the one number of what is used at the bottom of the screen (`--bottom-mini`, see
 * index.css): its height while it is drawn, followed as it changes (a failed command adds a line), nothing once
 * it is gone.
 */
function sayHeight(el: HTMLDivElement | null) {
  if (!el) return;
  const root = document.documentElement;
  const set = () => root.style.setProperty('--bottom-mini', `${el.offsetHeight}px`);
  set();
  const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(set);
  watch?.observe(el);
  return () => {
    watch?.disconnect();
    root.style.removeProperty('--bottom-mini');
  };
}

/**
 * The remote of the device a play is on, when the mini player offers one (a sheet of arrows, OK, Back, Home and
 * Play/Pause). Two kinds: a paired Apple TV (its Plex play, or a film sent straight to it by AirPlay, item 13), and a
 * Google TV Streamer paired with its remote in Settings, for a play by Google Cast on it (item 15). Each kind has its
 * own sheet in `RemoteSheet`.
 */
export type DeviceRemote = { kind: 'atv' | 'gtv'; id: string; player: string; name: string | null };
type RemoteFields = Pick<NowPlaying, 'appleTv' | 'appleTvName' | 'googleTv' | 'name' | 'player'>;
/** The play's device remote, or null. */
export function remoteOf(n: RemoteFields): DeviceRemote | null {
  if (n.appleTv) return { kind: 'atv', id: n.appleTv, player: n.player, name: n.appleTvName ?? null };
  if (n.googleTv) return { kind: 'gtv', id: n.googleTv, player: n.player, name: n.name.replace(/ · Google Cast$/, '') };
  return null;
}
/** The remote still belongs to a play that is listed (the same rule for every kind: dropped when its play ends). */
const remoteLive = (r: DeviceRemote, list: RemoteFields[]) => list.some((x) => { const o = remoteOf(x); return !!o && o.kind === r.kind && o.id === r.id && x.player === r.player; });

/** Where it is now: the last known position, moved on by the time since (while playing). */
const posOf = (n: NowPlaying, now: number) => Math.min(n.duration || Infinity, n.time + (n.state === 'playing' ? Math.max(0, now - n.at) : 0));

/**
 * A remote for what is playing on the TVs, at the bottom of every page: play/pause and the progress
 * right there; tap it for the full controls (jump, subtitles, audio, volume, next episode, stop, off).
 */
export default function MiniPlayer() {
  const { t } = useTranslation();
  const nav = useNavigate();
  const here = useLocation();
  const [list, setList] = useState<NowPlaying[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  /**
   * The remote shown in a sheet: never by itself, only on the Remote button's tap. Bound to the Plex player that
   * plays, so that Core connects only to the box it is sure is that player (W-1).
   */
  const [remoteFor, setRemoteFor] = useState<DeviceRemote | null>(null);
  const [now, setNow] = useState(Date.now());
  const [drag, setDrag] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // The last command that failed, for the "Try again" in the bar.
  const [failedCmd, setFailedCmd] = useState<{ action: string; value?: unknown } | null>(null);
  // The panel's history entry (overlayback.ts), held in a ref: the development double run of an effect
  // neither pushes twice nor goes back.
  const entry = useRef<Overlay | null>(null);
  // Looks that got no answer in a row; from the second one the bar says it is not up to date and stops
  // moving the position (it would otherwise run on to the end of the episode as if all was well).
  const missed = useRef(0);
  // When the last look got its answer: a jump is counted from the position shown, so it is sent only from a
  // panel that read it in the last 15 seconds (pollflight.ts; Core checks the same).
  const lookedAt = useRef(0);
  const [lostAt, setLostAt] = useState<number | null>(null);
  // What the Android app was last told plays (the players in Core's answer) and when (see load).
  const toldApp = useRef<{ key: string; at: number } | null>(null);
  // When this streak of failed looks last asked the Android app to look again (null: not yet; see load).
  const askedApp = useRef<number | null>(null);
  // "Stop and remove" asked about this TV's viewing (the question is on the screen).
  const [asking, setAsking] = useState<NowPlaying | null>(null);

  // The last answer seen for the picked TV: kept while it is missing from a look or two (see below).
  const selLast = useRef<NowPlaying | null>(null);
  const live = list.find((x) => x.player === sel);
  // The picked TV left out of one answer while another TV is in it (Core skips a TV with no timeline at
  // that moment): falling back to the other TV would move the open Stop, pause or seek to it. So the TV
  // stays on screen as it was last seen, its buttons off, until it is back or let go.
  const held = !live && list.length > 0 && selLast.current?.player === sel ? selLast.current : null;
  const cur = live ?? held ?? list[0] ?? null;
  const checking = held !== null;
  // A list with the held TV in it, for the 1/2 button and the TV chips.
  const shownList = held ? [held, ...list] : list;

  // The controls stay on the TV they show: with two TVs playing, a change in the order of the answer
  // would otherwise move Stop or pause to the other TV. So the player shown first is kept as the pick...
  useEffect(() => {
    if (!sel && cur) setSel(cur.player);
  }, [sel, cur?.player]);
  // ...until it has been gone for a while (not for one missed look), so the bar does not jump back to
  // it when it plays again hours later. The time is counted from the last look made while the page was
  // shown: a phone locked for an hour makes no looks, and its first look back may miss the TV once.
  const selSeen = useRef(0);
  useEffect(() => {
    if (!sel) return;
    if (live) {
      selSeen.current = Date.now();
      selLast.current = live;
    } else if (Date.now() - selSeen.current > 10_000) setSel(null);
  }, [list, sel]);

  // A drag of the position bar that never got its release (the controls closed under the finger, another
  // title began, the TV went missing for a look) must not freeze the bar, nor later send the title now
  // playing to that old position.
  useEffect(() => setDrag(null), [cur?.player, cur?.ratingKey, open, checking]);

  const load = useCallback(async () => {
    const q = open && cur?.canVolume ? `?volume=${encodeURIComponent(cur.player)}` : '';
    // With a time limit (lookWithLimit): a home that takes the connection and never answers is a missed look, so the
    // loop goes on, the bar says the connection is lost, and the app is asked to look again (below).
    const answer = await lookWithLimit<NowPlaying[]>(`/api/tvs/now${q}`);
    if (!answer) {
      missed.current++;
      if (missed.current >= 2) setLostAt((x) => x ?? Date.now());
      // In the Android app, two looks in a row without an answer, and every 30 s while they keep failing
      // (lookAgainDue): the app looks again at its address and its sign-in. An ended sign-in outside home shows
      // only like this while the page stays open: every request fails, and nothing else would send the owner to
      // sign in again. Asked once per streak, a check the app dropped or that got no answer was never tried
      // again. An older app has no lookAgain, and the call is then nothing.
      const askAt = Date.now();
      if (lookAgainDue(missed.current, askedApp.current, askAt)) {
        askedApp.current = askAt;
        appBridge()?.lookAgain?.();
      }
      return;
    }
    missed.current = 0;
    lookedAt.current = Date.now();
    askedApp.current = null;
    setLostAt(null);
    // A body cut on the way shows nothing new: the next look comes as usual.
    const data = answer.data;
    if (!data) return;
    // The title's pages read it too (their "Stop and remove…" while the title plays).
    setNowPlaying(data);
    // A received position is "now" for this device's clock (the Mac's clock may differ a little).
    const got = Date.now();
    setList((old) =>
      data.map((n) => {
        const fixed = { ...n, at: Math.min(n.at, got) };
        const prevVol = old.find((o) => o.player === n.player)?.volume;
        return n.volume === undefined && prevVol ? { ...fixed, volume: prevVol } : fixed;
      }),
    );
    // In the Android app: the "playing on TV" notification (lock screen too) while something plays. Told when
    // the set of TVs changes, and again every 30 s while it stays the same: the notification may have ended by
    // itself (Core left the TV out for a minute), or Android refused its start. The app starts it only when
    // none runs on this page's address, so the repeat costs nothing while it is up.
    const key = data.map((n) => n.player).join(',');
    const told = toldApp.current;
    if (!key) toldApp.current = null;
    else if (!told || told.key !== key || got - told.at >= 30_000) {
      toldApp.current = { key, at: got };
      appBridge()?.nowPlaying?.(data.length);
    }
  }, [open, cur?.player, cur?.canVolume]);

  // Every 3 s while something plays (or the controls are open), else every 15 s; not while hidden.
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      if (!document.hidden) await load().catch(() => {}); // a failed look must not end the loop
      if (!stop) timer = setTimeout(loop, list.length || open ? 3000 : 15000);
    };
    timer = setTimeout(loop, list.length || open ? 3000 : 0);
    const onShow = () => {
      if (document.hidden) return;
      selSeen.current = Date.now();
      void load();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [load, list.length, open]);

  // The clock for the moving position.
  useEffect(() => {
    if (!list.some((x) => x.state === 'playing')) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [list]);

  // The phone's Back button (and swipe back) closes the controls instead of leaving the page; with a question
  // over them (Turn off the TV?), Back and Escape answer the question and the controls stay. The entry is
  // taken by the tap that opens them, not by an effect: a close and an open in one task leave `open` true
  // for React, and an effect on it would not run again, leaving the controls open with no entry.
  const openPanel = () => {
    if (!entry.current) {
      const o: Overlay = overlays().open('miniPlayer', () => {
        // Left by Back, or by a change of page (the panel lives in the frame, not in the page).
        if (entry.current === o) entry.current = null;
        setOpen(false);
      });
      entry.current = o;
    }
    setOpen(true);
  };
  // A title's watch button while it plays ("Playing now on <TV> — remote"): that player's controls, or its Apple TV's
  // remote, as a tap on the strip opens them. A player the strip does not list (any more): what the strip shows.
  const openFor = useRef<(player: string | null, o?: { remote?: boolean }) => void>(() => {});
  openFor.current = (player, o) => {
    const x = (player ? shownList.find((y) => y.player === player) : null) ?? cur;
    if (!x) return;
    setSel(x.player);
    const r = remoteOf(x);
    // The remote itself when asked for it (a title page's Remote), or when it is the play's only control.
    if (r && (o?.remote || x.remoteOnly)) setRemoteFor(r);
    else openPanel();
  };
  const openStable = useCallback((player: string | null, o?: { remote?: boolean }) => openFor.current(player, o), []);
  // An Apple TV's remote belongs to the play it was opened for: once that play is no longer listed, it is let go.
  // (lg-not-atv, the owner on 0.9.287: a remote left open when the Apple TV's play ended was kept, unseen while
  // nothing played, and came back over the LG TV's play that followed, as if it were that TV's remote.)
  useEffect(() => {
    if (remoteFor && !remoteLive(remoteFor, shownList)) setRemoteFor(null);
  }, [shownList, remoteFor]);
  useOpenPlayer(openStable);
  // While the controls are open the page behind them does not scroll (a swipe on or around the panel moved Home
  // under it): the sheets' own lock, so there is one way in the app. The page keeps its place, and has it back on close.
  useEffect(() => (open ? lockScroll() : undefined), [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && overlays().escape(e, entry.current) && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  // Its own entry only: under a question it is marked done and the question stays (overlayback.ts).
  const close = () => {
    const o = entry.current;
    entry.current = null;
    o?.close();
    setOpen(false);
  };
  /**
   * A tap on the picture or the name: the controls close and the title's page opens; the TV goes on playing. The
   * controls' entry is given back by the Back helper's one way of leaving a place (`leave`): the page takes the
   * place of that entry, so Back returns to the page he was on and never opens the controls again. On that very
   * page already, it only closes (an episode's link still moves the show's page to that episode).
   */
  const toPage = (href: string) => {
    if (here.pathname + here.search === href) return close();
    const o = entry.current;
    entry.current = null;
    overlays().leave((replace) => nav(href as To, { replace }), o);
    setOpen(false);
  };
  /**
   * "Stop and remove" worked: nothing plays there any more, so the controls close. On the page of a film or show
   * that left the library, that page gives way to its list, as after a plain removal; one episode removed: the
   * show's page shows it at once.
   */
  const stopRemoved = (d: StopRemoveDone) => {
    const was = asking;
    setAsking(null);
    const other = was ? list.find((x) => x.player !== was.player) : undefined;
    if (other) setSel(other.player);
    if (d.episode) {
      libraryChanged(d.kind, d.id);
      return close();
    }
    const listPage = d.kind === 'movie' ? '/movies' : '/tv';
    if (here.pathname !== `${listPage}/${d.id}`) return close();
    const o = entry.current;
    entry.current = null;
    overlays().leave((replace) => nav(listPage, { replace }), o);
    setOpen(false);
  };
  // Nothing playing any more: close.
  useEffect(() => {
    if (open && !cur) close();
  }, [open, cur]);

  /** The name of a command, for "Pause - not done". */
  const actionName = (action: string, value?: unknown) => {
    const v = Number(value);
    const key: Record<string, string> = {
      play: 'play', pause: 'pause', seek: 'position', stop: 'stop', power: 'power', next: 'next', prev: 'prev', subtitle: 'subtitles', audio: 'audio', mute: 'mute', autonext: 'autoNext',
      volume: value === 'down' ? 'volDown' : 'volUp',
      skip: v === -10 ? 'back10' : v < 0 ? 'back30' : v === 30 ? 'fwd30' : 'fwd2m',
    };
    return t(`mini.${key[action] ?? 'position'}`);
  };

  const send = async (action: string, value?: unknown) => {
    if (!cur || checking) return;
    setErr(null);
    setFailedCmd(null);
    setBusy(action);
    // As it was before the tap: put back when the command did not get through.
    const before = cur;
    const failed = (why: string) => {
      setErr(t('mini.failed', { action: actionName(action, value), why }));
      setFailedCmd({ action, value });
      setList((l) => l.map((x) => (x.player === before.player ? { ...x, state: before.state, time: posOf(before, Date.now()), at: Date.now(), autoNext: before.autoNext } : x)));
    };
    // Show it at once; the TV confirms (or not) on the next look.
    const patch: Partial<NowPlaying> | null =
      action === 'play' ? { state: 'playing' } : action === 'pause' ? { state: 'paused' } : action === 'seek' ? { time: Number(value) } : action === 'skip' ? { time: Math.max(0, posOf(cur, Date.now()) + Number(value) * 1000) } : null;
    // A jump from a panel that has not heard from home for 15 seconds is not sent: the position it shows is old.
    const age = Date.now() - lookedAt.current;
    if (!pressAllowed(action, age)) {
      failed(t('mini.err.stale_position'));
      setBusy(null);
      void load();
      return;
    }
    if (patch) setList((l) => l.map((x) => (x.player === cur.player ? { ...x, ...patch, time: patch.time ?? posOf(x, Date.now()), at: Date.now() } : x)));
    // A quick press waits 6 seconds for Core's answer and is then given up on (the request is cut, so one still
    // waiting in the browser never goes out: on Nov 15 presses waited there behind requests that hung, and reached
    // the TV together minutes later). Core itself drops a press it could not hand over within 3 seconds and says
    // "not sent" (`not_sent`): only then is "dropped" said. Given up on from here, the page cannot know, and says
    // that no answer came. Turning the TV off and moving to another episode take their time on purpose.
    const stop = new AbortController();
    const limit = QUICK_PRESSES.includes(action) ? setTimeout(() => stop.abort(), PRESS_LIMIT_MS) : undefined;
    try {
      const r = await fetch('/api/tvs/control', { method: 'POST', headers: { 'content-type': 'application/json' }, // The title the panel shows: Core acts on a play by Google Cast or AirPlay only if that is what plays there now.
        // An Apple TV's play names its box: Core sends the box's own keys (`via: 'atv'`).
        body: JSON.stringify({ player: cur.player, action, value, age, key: cur.ratingKey, ...(cur.via === 'atv' && cur.appleTv ? { box: cur.appleTv } : {}) }), signal: stop.signal });
      const b = (await r.json().catch(() => ({}))) as { error?: string; note?: string; volume?: NowPlaying['volume'] };
      // A 5xx with no reason of Core's own is the tunnel's error page (Core restarting): CineHarbor did not
      // answer, which is not the TV's fault.
      // The LG TV of the path refused a volume tap: the same reasons as for "Turn off the TV", said of the volume.
      const why = (action === 'volume' || action === 'mute') && b.error && ['tv_shows_other', 'tv_not_read', 'tv_is_off'].includes(b.error) ? `${b.error}_volume` : b.error;
      if (!r.ok) failed(r.status >= 500 && !b.error ? t('mini.err.noAnswer') : t(`mini.err.${why}`, { defaultValue: t('mini.err.generic') }));
      else if (b.volume) setList((l) => l.map((x) => (x.player === cur.player ? { ...x, volume: b.volume } : x)));
      // The TV was already off: the play is stopped and the controls close, so the words come as a short message.
      if (r.ok && b.note === 'already_off') showToast(t('mini.alreadyOff'), { error: false });
      // Closed only when it worked: a failed Stop or Turn off keeps the controls open with the reason.
      if ((action === 'stop' || action === 'power') && r.ok) {
        // The owner ended this TV himself: the bar moves on to another TV that plays, instead of waiting
        // on this one as if it had only missed a look.
        const other = list.find((x) => x.player !== cur.player);
        if (other) setSel(other.player);
        close();
      }
    } catch {
      failed(t('mini.err.noAnswer'));
    } finally {
      clearTimeout(limit);
      setBusy(null);
      if (!patch) void load();
    }
  };

  /**
   * "Turn off the TV" on an Apple TV with no LG on its path: the Apple TV is put to sleep by its own order route
   * (routes/appletv.ts: an Apple TV's orders start there alone), on this tap only. Its end is seen in the list.
   * A film sent straight to the box by AirPlay (airplay-off) is stopped first, by its own Stop: a stop that fails sends
   * no sleep (the reason stays in the controls); a sleep that fails after the stop is said in a message, since the
   * controls close with the play.
   */
  const sleepBox = async () => {
    if (!cur?.appleTv || checking) return;
    const box = cur.appleTv;
    const boxName = `\u2068${cur.appleTvName ?? cur.name}\u2069`;
    const stopFirst = cur.via === 'airplay';
    const orderWhy = (r: Response | null, b: { error?: string }) => (!r ? t('mini.err.noAnswer') : t(`atv.actFail.${b.error ?? 'x'}`, { defaultValue: t('mini.err.generic') }));
    setErr(null);
    setFailedCmd(null);
    setBusy('power');
    try {
      if (stopFirst) {
        const s = await fetch('/api/tvs/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ player: cur.player, action: 'stop', key: cur.ratingKey }) }).catch(() => null);
        const sb = (s ? await s.json().catch(() => ({})) : {}) as { error?: string };
        if (!s?.ok) {
          const why = !s || (s.status >= 500 && !sb.error) ? t('mini.err.noAnswer') : t(`mini.err.${sb.error}`, { defaultValue: t('mini.err.generic') });
          setErr(t('mini.failed', { action: actionName('power'), why }));
          return;
        }
      }
      const r = await fetch(`/api/appletvs/${encodeURIComponent(box)}/order`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ what: 'sleep' }) }).catch(() => null);
      const b = (r ? await r.json().catch(() => ({})) : {}) as { error?: string };
      // Stopped there: the bar moves on to another TV that plays, as after Stop.
      const ended = () => {
        const other = list.find((x) => x.player !== cur.player);
        if (other) setSel(other.player);
        close();
      };
      if (r?.ok) ended();
      else if (stopFirst) {
        showToast(t('mini.sleepFailed', { box: boxName, why: orderWhy(r, b) }));
        ended();
      } else setErr(t('mini.failed', { action: actionName('power'), why: orderWhy(r, b) }));
    } finally {
      setBusy(null);
      if (stopFirst) void load();
    }
  };

  /** Release of the position bar: jump there. */
  const commitSeek = () => {
    if (drag == null || !cur || checking) return;
    const to = drag;
    setDrag(null);
    void send('seek', to);
  };

  if (!cur) return null;
  // No answer for a while: the position stays where it was then, not guessed on.
  const pos = drag ?? posOf(cur, lostAt ?? now);
  const pct = cur.duration ? Math.min(100, (pos / cur.duration) * 100) : 0;
  const playing = cur.state !== 'paused';
  const toggle = () => void send(playing ? 'pause' : 'play');
  const nearEnd = cur.kind === 'episode' && cur.hasNext && cur.duration > 0 && cur.duration - pos < 3 * 60_000;
  const btn = 'flex items-center justify-center rounded-full disabled:opacity-40';
  // The row of the play's ends: equal width (three fit at 412 px), icon over its label, a long label on two lines.
  const actBtn = 'flex min-h-[3.5rem] min-w-0 max-w-[9.5rem] flex-1 basis-0 flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2 text-center text-sm leading-tight disabled:opacity-40';
  const pageLabel = cur.kind === 'episode' ? t('mini.toShow') : t('mini.toFilm');
  // One quiet line whenever Plex converts the video of what plays (stronger words while the Mac barely keeps up);
  // it goes when the conversion ends. Which sentences: `convertingLine` (web/src/converting.ts).
  const slowLine = convertingLine(cur.converting, cur.kind, !!lostAt)?.map((k) => t(k)).join(' ') ?? null;
  // What a screen reader says for the name's link: the title (and the episode's line), then where the link leads.
  const linkName = [cur.title, cur.episode, pageLabel].filter(Boolean).join(', ');

  return (
    <>
      {/* Above the bar at the bottom of a phone (its share of the bottom number, none on a wide screen). Its own
          height is its share of that number, while it is drawn: the end of every page, Organize's bar and the
          toast make room for it. The system's own bottom inset is taken by the bar when the bar is there. */}
      <div
        ref={sayHeight}
        data-mini-player
        // A sideways swipe here is not a swipe back (Hero.tsx's useSwipeBack), nor around the open panel below.
        data-noswipe
        className="bg-panel border-line fixed inset-x-0 z-40 border-t shadow-2xl md:start-56"
        style={{ bottom: 'var(--bottom-bar)', paddingBottom: 'max(0px, calc(env(safe-area-inset-bottom) - var(--bottom-bar)))' }}
      >
        <div dir="ltr" className="bg-line h-1 w-full">
          <div className={`bg-accent h-1 transition-[width] duration-1000 ease-linear ${lostAt ? 'opacity-40' : ''}`} style={{ width: `${pct}%` }} />
        </div>
        <div className="flex items-center gap-3 px-3 py-2">
          {/* Plex cannot control an Apple TV: a tap on what plays there opens its remote, never controls that would fail. */}
          <button
            className="flex min-w-0 flex-1 items-center gap-3 text-start"
            onClick={cur.remoteOnly && remoteOf(cur) ? () => setRemoteFor(remoteOf(cur)) : openPanel}
            aria-label={cur.remoteOnly ? t('mini.remote') : t('mini.open')}
          >
            {cur.thumb ? <img src={cur.thumb} alt="" className="h-12 w-8 shrink-0 rounded object-cover" /> : <div className="bg-line h-12 w-8 shrink-0 rounded" />}
            <div className="min-w-0">
              {/* Its own direction (an English title in Hebrew is cut at its end, not its beginning), still aligned with the line below. */}
              <div className="truncate text-sm font-medium rtl:text-right" dir="auto">{cur.title}</div>
              {lostAt ? (
                <div className="text-muted text-xs leading-tight">⚠ {t('mini.offline')}</div>
              ) : (
              <div className="text-muted truncate text-xs">
                {/* The state before the TV name: when the line is cut, the name goes (it is in the controls). */}
                {cur.episode ? <bdi dir="ltr">{cur.episode.split(' · ')[0]}</bdi> : null}
                {cur.episode ? ' · ' : ''}
                {cur.state === 'buffering' ? `${t('mini.buffering')} · ` : ''}
                {cur.resumingTo ? `⏩ ${t('mini.resuming', { time: fmtTime(cur.resumingTo) })} · ` : ''}
                {nearEnd && cur.autoNext !== false ? `⏭ ${t('mini.nextSoon')} · ` : ''}
                {checking ? `${t('mini.checking')} · ` : ''}
                📺 <bdi>{cur.name}</bdi>
              </div>
              )}
            </div>
          </button>
          {remoteOf(cur) && (
            <button data-mini-atv-remote={remoteOf(cur)!.kind === 'atv' ? '' : undefined} data-mini-gtv-remote={remoteOf(cur)!.kind === 'gtv' ? '' : undefined} data-mini-remote={remoteOf(cur)!.kind} className="text-muted shrink-0 rounded-full border border-current px-2 py-1 text-xs" onClick={() => setRemoteFor(remoteOf(cur))}>
              {t('mini.remote')}
            </button>
          )}
          {shownList.length > 1 && (
            <button className="text-muted rounded-full border border-current px-2 text-xs" onClick={() => setSel(shownList[(shownList.indexOf(cur) + 1) % shownList.length].player)} aria-label={t('mini.otherTv')}>
              {shownList.indexOf(cur) + 1}/{shownList.length}
            </button>
          )}
          {!cur.remoteOnly && (
          <div dir="ltr" className="flex items-center gap-1">
            {cur.via !== 'atv' && (
            <button className={`${btn} text-muted h-10 w-10 text-sm`} disabled={checking} onClick={() => void send('skip', -10)} aria-label={t('mini.back10')}>
              ⟲10
            </button>
            )}
            <button className={`${btn} bg-accent h-11 w-11 text-lg text-black`} disabled={checking} onClick={toggle} aria-label={playing ? t('mini.pause') : t('mini.play')}>
              {playing ? '❚❚' : '▶'}
            </button>
          </div>
          )}
        </div>
        {slowLine && (
          <p data-mini-converting className="text-muted px-3 pb-2 text-xs">
            {slowLine}
          </p>
        )}
        {/* A command that failed says so here too: with the controls closed it was seen nowhere. */}
        {err && (
          <div className="flex items-center gap-2 px-3 pb-2 text-xs text-amber-300">
            <span className="min-w-0 flex-1">{err}</span>
            {failedCmd && (
              <button className="shrink-0 rounded border border-amber-300/60 px-2 py-1" onClick={() => void send(failedCmd.action, failedCmd.value)}>
                {t('mini.retry')}
              </button>
            )}
            <button className="text-muted shrink-0 px-2 py-1" onClick={() => setErr(null)} aria-label={t('mini.close')}>
              ✕
            </button>
          </div>
        )}
      </div>

      {remoteFor && remoteLive(remoteFor, shownList) && <RemoteSheet remote={remoteFor} onClose={() => setRemoteFor(null)} />}

      {open && (
        <div data-noswipe className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 md:items-center" onClick={close}>
          <div
            // Its own content scrolls when it is taller than the screen, and a scroll that reaches its end stops there.
            data-mini-panel
            className="bg-panel border-line max-h-[92vh] w-full max-w-lg space-y-4 overflow-y-auto overscroll-contain rounded-t-2xl border p-5 md:rounded-2xl"
            style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              {cur.thumb && <TitleLink href={cur.href} label={pageLabel} go={toPage} picture>
                <img src={cur.thumb} alt="" className="h-28 w-[4.7rem] shrink-0 rounded-lg object-cover" />
              </TitleLink>}
              <div className="min-w-0 flex-1">
                <TitleLink href={cur.href} label={pageLabel} name={linkName} go={toPage}>
                  <div className="text-lg font-semibold">{cur.title}</div>
                  {cur.episode && (
                    <div className="text-muted text-sm">
                      <bdi dir="ltr">{cur.episode}</bdi>
                    </div>
                  )}
                </TitleLink>
                <div className="text-muted mt-1 text-sm">📺 {cur.name}</div>
                {checking && <div className="mt-1 text-sm text-amber-300">{t('mini.checking')}</div>}
                {lostAt && <div className="mt-1 text-sm text-amber-300">⚠ {t('mini.offline')}</div>}
                {shownList.length > 1 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {shownList.map((x) => (
                      <button key={x.player} className={`rounded-full px-2 py-0.5 text-xs ${x.player === cur.player ? 'bg-accent text-black' : 'border-line text-muted border'}`} onClick={() => setSel(x.player)}>
                        {x.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button className="text-muted text-xl" onClick={close} aria-label={t('mini.close')}>
                ✕
              </button>
            </div>

            <div dir="ltr">
              <input
                type="range"
                className="accent-accent w-full"
                min={0}
                max={Math.max(1, cur.duration)}
                step={1000}
                value={pos}
                // No jumps on an Apple TV's play (not known to be taken): the bar only shows the place.
                disabled={checking || cur.via === 'atv'}
                aria-label={t('mini.position')}
                onChange={(e) => setDrag(Number(e.target.value))}
                onPointerUp={() => void commitSeek()}
                onKeyUp={() => void commitSeek()}
                onTouchEnd={() => void commitSeek()}
              />
              <div className="text-muted flex justify-between text-xs tabular-nums">
                <span>{fmtTime(pos)}</span>
                <span>-{fmtTime(Math.max(0, cur.duration - pos))}</span>
              </div>
            </div>
            {slowLine && (
              <p data-mini-converting className="text-muted -mt-2 text-center text-sm">
                {slowLine}
              </p>
            )}
            {/* While the TV loads and jumps to where it stopped, 0:00 and a Pause button alone look stuck. */}
            {(cur.state === 'buffering' || !!cur.resumingTo) && (
              <p className="text-muted -mt-2 text-center text-sm">
                {cur.state === 'buffering' ? t('mini.buffering') : ''} {cur.resumingTo ? t('mini.resuming', { time: fmtTime(cur.resumingTo) }) : ''}
              </p>
            )}

            <div dir="ltr" className="flex items-center justify-center gap-3">
              {cur.via !== 'atv' && (
              <button className={`${btn} border-line h-12 w-12 border text-sm`} disabled={checking} onClick={() => void send('skip', -30)} aria-label={t('mini.back30')}>
                ⟲30
              </button>
              )}
              {/* On an Apple TV's Plex play: the remote's Left, which Plex takes as its skip back (item 4). */}
              <button data-mini-skip="-10" className={`${btn} border-line h-12 w-12 border text-sm`} disabled={checking} onClick={() => void send('skip', -10)} aria-label={t('mini.back10')}>
                ⟲10
              </button>
              <button className={`${btn} bg-accent h-16 w-16 text-2xl text-black`} disabled={checking} onClick={toggle} aria-label={playing ? t('mini.pause') : t('mini.play')}>
                {cur.state === 'buffering' ? <span className="h-7 w-7 animate-spin rounded-full border-[3px] border-black border-t-transparent" aria-hidden /> : playing ? '❚❚' : '▶'}
              </button>
              {/* On an Apple TV's Plex play: the remote's Right, Plex's skip forward (item 4). */}
              <button data-mini-skip="30" className={`${btn} border-line h-12 w-12 border text-sm`} disabled={checking} onClick={() => void send('skip', 30)} aria-label={t('mini.fwd30')}>
                30⟳
              </button>
              {cur.via !== 'atv' && (
              <button className={`${btn} border-line h-12 w-12 border text-sm`} disabled={checking} onClick={() => void send('skip', 120)} aria-label={t('mini.fwd2m')}>
                {/* Isolated: a Hebrew label inside these left-to-right buttons would otherwise swap with the arrow. */}
                <bdi>{t('mini.fwd2mShort')}</bdi>⟳
              </button>
              )}
            </div>
            {cur.via === 'atv' && <p className="text-muted -mt-2 text-center text-xs">{t('mini.jumpsAtv')}</p>}

            {(cur.hasNext || cur.hasPrev) && (
              // Previous on the left, next on the right in Hebrew too: like the transport buttons above.
              <div dir="ltr" className="flex gap-2">
                {cur.hasPrev && (
                  <button className="border-line flex-1 rounded-xl border py-2 text-sm" disabled={checking || busy === 'prev'} onClick={() => void send('prev')}>
                    ⏮ {busy === 'prev' ? t('tvs.sending') : t('mini.prev')}
                  </button>
                )}
                {cur.hasNext && (
                  <button className={`flex-1 rounded-xl py-2 text-sm font-medium ${nearEnd ? 'bg-accent text-black' : 'border-line border'}`} disabled={checking || busy === 'next'} onClick={() => void send('next')}>
                    ⏭ {busy === 'next' ? t('tvs.sending') : t('mini.next')}
                  </button>
                )}
              </div>
            )}
            {cur.kind === 'episode' && cur.hasNext && (
              <label className="text-muted flex items-center justify-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-accent h-4 w-4"
                  checked={cur.autoNext !== false}
                  disabled={checking}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setList((l) => l.map((x) => (x.player === cur.player ? { ...x, autoNext: on } : x)));
                    void send('autonext', on);
                  }}
                />
                {t('mini.autoNext')}
              </label>
            )}

            {/* A play by Google Cast or AirPlay: its subtitle files and its sounds, when it has them to choose from. */}
            {(!cur.via || cur.subtitles.length > 0 || cur.audio.length > 1) && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {(!cur.via || cur.subtitles.length > 0) && (
              <label className="text-sm">
                <span className="text-muted mb-1 block text-xs">💬 {t('mini.subtitles')}</span>
                <select className="bg-bg border-line w-full rounded-lg border px-2 py-2" value={cur.subtitles.find((s) => s.selected)?.id ?? 0} disabled={checking} onChange={(e) => void send('subtitle', Number(e.target.value))}>
                  <option value={0}>{t('mini.subsOff')}</option>
                  {cur.subtitles.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
              )}
              {cur.audio.length > 1 && (
                <label className="text-sm">
                  <span className="text-muted mb-1 block text-xs">🔈 {t('mini.audio')}</span>
                  <select className="bg-bg border-line w-full rounded-lg border px-2 py-2" value={cur.audio.find((s) => s.selected)?.id ?? cur.audio[0]?.id} disabled={checking} onChange={(e) => void send('audio', Number(e.target.value))}>
                    {cur.audio.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            )}

            {cur.canVolume && (
              <div dir="ltr" className="flex items-center justify-center gap-3">
                {!cur.volumeKeys && (
                <button className={`${btn} border-line h-11 w-11 border text-lg`} disabled={checking} onClick={() => void send('mute', !cur.volume?.muted)} aria-label={t('mini.mute')}>
                  {cur.volume?.muted ? '🔇' : '🔊'}
                </button>
                )}
                <button className={`${btn} border-line h-11 w-11 border text-xl`} disabled={checking} onClick={() => void send('volume', 'down')} aria-label={t('mini.volDown')}>
                  −
                </button>
                {/* A number only when it is the TV's own (an LG's); the Apple TV's volume keys tell nothing back. */}
                {cur.volumeKeys ? <span className="w-10 text-center" aria-hidden>🔊</span> : <span className="w-10 text-center tabular-nums">{cur.volume ? cur.volume.level : '…'}</span>}
                <button className={`${btn} border-line h-11 w-11 border text-xl`} disabled={checking} onClick={() => void send('volume', 'up')} aria-label={t('mini.volUp')}>
                  +
                </button>
              </div>
            )}
            {!cur.canVolume && cur.volumeFixed && <p className="text-muted text-center text-sm">{t('mini.volumeFixed')}</p>}
            {cur.canVolume && cur.volumeKeys && <p className="text-muted -mt-2 text-center text-xs">{t('mini.volumeKeys')}</p>}

            {cur.phoneSound && <PhoneSound player={cur.player} ratingKey={cur.ratingKey} view={cur.phoneSound} tv={cur.state} disabled={checking} />}

            {err && <p className="text-center text-sm text-amber-300">{err}</p>}

            {/* The play's ends, one tidy row of equal buttons (airplay-off): Stop, the device's own remote (items 4 and 13:
                its sheet opens over the controls) and Turn off the TV, in a calm warning colour, never alarming. */}
            <div data-mini-actions className="border-line flex justify-center gap-2 border-t pt-4">
              <button data-mini-stop className={`${actBtn} border-line bg-bg font-medium`} disabled={checking} onClick={() => void send('stop')}>
                <ActIcon kind="stop" />
                <span>{t('mini.stop')}</span>
              </button>
              {remoteOf(cur) && (
                <button data-mini-panel-remote={remoteOf(cur)!.kind} className={`${actBtn} border-line`} disabled={checking} onClick={() => setRemoteFor(remoteOf(cur))}>
                  <ActIcon kind="remote" />
                  <span>{t('mini.remote')}</span>
                </button>
              )}
              {cur.canPower && (
                <button
                  data-mini-power={cur.powerSleep ? 'sleep' : 'tv'}
                  className={`${actBtn} border-amber-500/40 bg-amber-500/10 text-amber-200`}
                  disabled={checking || busy === 'power'}
                  onClick={async () => {
                    // An AirPlay film is stopped before the box sleeps (airplay-off); a Plex play on the box ends with its sleep.
                    const ask = !cur.powerSleep ? t('mini.powerConfirm', { tv: `\u2068${cur.name}\u2069` }) : cur.via === 'airplay' ? t('mini.stopSleepConfirm', { box: `\u2068${cur.appleTvName ?? cur.name}\u2069` }) : t('mini.sleepConfirm', { tv: `\u2068${cur.name}\u2069` });
                    if (await askConfirm(ask, { danger: true })) void (cur.powerSleep ? sleepBox() : send('power'));
                  }}
                >
                  <ActIcon kind="power" />
                  <span>{busy === 'power' ? t('tvs.sending') : t('mini.power')}</span>
                </button>
              )}
            </div>
            <p className="text-muted text-center text-xs">{t('mini.note')}</p>
            {/* For bad content: one quiet line at the very bottom, only for what is in the library (its page is known). */}
            {lineInControls(cur) && (
              <button className="text-muted mx-auto block text-center text-xs underline disabled:opacity-40" disabled={checking || !!asking} onClick={() => setAsking(cur)}>
                {t('stopRemove.line')}
              </button>
            )}
          </div>
        </div>
      )}
      {asking && (
        <StopAndRemove
          playing={asking}
          onCancel={() => setAsking(null)}
          onDone={stopRemoved}
          // A refusal keeps the controls open, with its sentence where a failed command's goes.
          onFailed={(sentence) => {
            setAsking(null);
            setFailedCmd(null);
            setErr(sentence);
          }}
          // Stopped, and the title was already gone from the library (removed from another device). On that title's
          // own page: as after a removal (the page goes back to its list). Anywhere else the controls say it, and
          // a page of the title reads it again.
          onGone={(d, sentence) => {
            if (!d.episode && here.pathname === `${d.kind === 'movie' ? '/movies' : '/tv'}/${d.id}`) return stopRemoved(d);
            setAsking(null);
            setFailedCmd(null);
            setErr(sentence);
            libraryChanged(d.kind, d.id);
          }}
        />
      )}
    </>
  );
}

/** The icons of the row of the play's ends: drawn in the text's colour, the same size and weight. */
function ActIcon({ kind }: { kind: 'stop' | 'remote' | 'power' }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {kind === 'stop' && <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />}
      {kind === 'remote' && (
        <>
          <rect x="7" y="2.5" width="10" height="19" rx="3" />
          <circle cx="12" cy="8" r="2" />
          <path d="M10 14h4M10 17.5h4" />
        </>
      )}
      {kind === 'power' && (
        <>
          <path d="M12 3v8" />
          <path d="M6.6 6.6a8 8 0 1 0 10.8 0" />
        </>
      )}
    </svg>
  );
}

/** The sheet of a device's remote, by its kind: a paired Apple TV's, or a Google TV Streamer's (item 15). */
function RemoteSheet({ remote, onClose }: { remote: DeviceRemote; onClose: () => void }) {
  const { t } = useTranslation();
  // The device's name is isolated (\u2068 \u2069): an English name inside Hebrew keeps its punctuation in place.
  if (remote.kind === 'gtv')
    return (
      <Sheet id="googletv-remote" title={t('rc.titleOf', { name: `\u2068${remote.name ?? ''}\u2069` })} onClose={onClose}>
        <li className="px-4 py-3">
          <GoogleTvKeys id={remote.id} />
          <RemoteClose />
        </li>
      </Sheet>
    );
  return (
    <Sheet id="appletv-remote" title={remote.name ? t('atv.remote.titleOf', { name: `\u2068${remote.name}\u2069` }) : t('atv.remote.title')} onClose={onClose}>
      <li className="px-4 py-3">
        <AppleTvRemote id={remote.id} player={remote.player} />
        <RemoteClose />
      </li>
    </Sheet>
  );
}

/** Closes the remote's sheet (a tap outside it, or Back, does too); closing it lets the Apple TV go. */
function RemoteClose() {
  const { t } = useTranslation();
  const close = useSheetClose();
  return (
    <button data-atv-remote-close className="border-line mt-3 h-11 w-full rounded-lg border text-sm" onClick={close}>
      {t('mini.close')}
    </button>
  );
}

/**
 * The picture, or the name with the episode's line, of the open controls: a quiet link to the title's page (it looks
 * as before), or as before with no page. The picture is the same link a second time, left out for a screen reader and
 * the Tab key, so it is read as one link. `label` (where it leads) is the tip on hover; `name` is what a screen reader
 * says for the name's link: the title first, so it is still heard. A tap with a key held, or not the main button, is
 * the browser's own.
 */
function TitleLink({ href, label, name, go, picture = false, children }: { href?: string | null; label: string; name?: string; go: (href: string) => void; picture?: boolean; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a
      href={href}
      title={label}
      aria-label={picture ? undefined : (name ?? label)}
      aria-hidden={picture || undefined}
      tabIndex={picture ? -1 : undefined}
      className={picture ? 'shrink-0' : 'block'}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        go(href);
      }}
    >
      {children}
    </a>
  );
}
