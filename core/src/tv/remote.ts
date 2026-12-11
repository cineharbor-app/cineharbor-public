/**
 * The mini player: what the home's TVs are playing right now, and a remote for them (play/pause, jump,
 * subtitles, audio track, volume, next episode, stop, turn off), so nobody has to pick up the TV remote
 * or open the LG app. Positions come from the progress relay (TVs we started) or from Plex's own
 * sessions (a title started on the TV itself); commands go through Plex, volume and power to the LG TV.
 */
import type { StateStore } from '../discovery/candidates.ts';
import type { PlexClient } from '../plex/plex.ts';
import type { Engines } from '../engines/provision.ts';
import { anyRemoved, removedAt, titlePage } from '../plex/history.ts';
import { LgTv } from './lg.ts';
import { openLg } from './lgaddress.ts';
import { conversionOf, saysConversion, SlowConversions } from './converting.ts';
import { nextInOrder, prevInOrder } from './next.ts';
import { learnAv1, noteConversions, noteItemFormats } from './av1lesson.ts';
import { appleTvPairing } from './appletv/pairing.ts';
import { displayName, playOnTv, resolvePlayerTv, relayTimeline, shortPlayerName, subtitleMemory, tvRecords, userControlled, pokeRelay, relayResumeTo, autoNextOn, setAutoNext, stoppedByViewer, markTurnedOff, clearTurnedOff, isTurnedOff, followingKey, stopRelay, relaysNow, type Player, type TvRecord } from './tvs.ts';

export interface Track {
  id: number;
  label: string;
  selected: boolean;
}
export interface NowPlaying {
  player: string;
  /** The id of the paired Apple TV this plays on, when that is certain (`AppleTvPairing.boxForPlayer`). */
  appleTv?: string;
  /** That Apple TV's name, as its card shows it. */
  appleTvName?: string;
  /** Plex cannot control this player (Plex for Apple TV): the Apple TV's remote is its only control. */
  remoteOnly?: boolean;
  /** A play by Google Cast on a Google TV Streamer paired with its remote in Settings: that device's mark (its Remote). */
  googleTv?: string;
  /**
   * A play CineHarbor follows itself (tv/directnow.ts): by Google Cast, or straight on an Apple TV by AirPlay; or `atv`:
   * a title in Plex on a paired Apple TV, controlled with the box's own remote keys (tv/appletv/mini.ts).
   */
  via?: 'cast' | 'airplay' | 'atv';
  /** `atv`: no LG on the box's path, so the volume is the remote's keys (no number, no mute). */
  volumeKeys?: boolean;
  /**
   * `atv`, or `airplay` on a box paired for its remote: no LG on the box's path, so "Turn off the TV" puts the Apple TV
   * to sleep (its own order route; an AirPlay film is stopped first, by the page).
   */
  powerSleep?: boolean;
  /** The TV's id in the TV list ("lg:…" / "plex:…"). */
  tv: string;
  name: string;
  ratingKey: string;
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  thumb: string | null;
  state: 'playing' | 'paused' | 'buffering';
  /** Position (ms) at `at` (epoch ms): the page moves it on by itself while playing. */
  time: number;
  duration: number;
  at: number;
  subtitles: Track[];
  audio: Track[];
  /** A paired LG TV: volume and power from here. */
  canVolume: boolean;
  canPower: boolean;
  hasNext: boolean;
  hasPrev: boolean;
  /** About to jump to where it was stopped (ms): the TV shows the beginning for a few seconds first. */
  resumingTo?: number | null;
  /** At the end of this episode the next one starts by itself (the viewer can turn it off). */
  autoNext: boolean;
  volume?: { level: number; muted: boolean } | null;
  /**
   * This app's page for it: the film's, or the show's at that episode (`titlePage`, the same as a Recently watched
   * row); null when the engines' library does not hold it, or that cannot be told right now.
   */
  href: string | null;
  /**
   * Plex converts the video of what plays (tv/converting.ts): `slow` when the Mac barely keeps up (two slow reads
   * in a row, at least 20 s apart), `burn` when Plex also draws the subtitles into the picture. Only the sound is
   * converted: `video` false and `sound` true (never slow). Null: nothing is converted, or it cannot be told right now.
   */
  converting: { video: boolean; slow: boolean; burn?: true; sound?: true; light?: true } | null;
}

type Meta = {
  kind: 'movie' | 'episode';
  title: string;
  episode: string | null;
  thumb: string | null;
  duration: number;
  partId: number | null;
  subtitles: Track[];
  audio: Track[];
  showKey: string | null;
  /** An episode's season and number, as Plex gives them (null for a film, or when Plex did not say). */
  season: number | null;
  number: number | null;
  /** The video format of each version of the item, as Plex names it (for tv/av1lesson.ts). */
  videoCodecs: string[];
  at: number;
};
type Tl = { state: string; time: number; duration: number; ratingKey: string; at: number };

const metaCache = new Map<string, Meta>();
const nextCache = new Map<string, { prev: string | null; next: string | null; at: number }>();
let playersCache: { list: Player[]; at: number } | null = null;
/** What a command just did, shown until the TV confirms it (it answers slowly, or not at all). */
const optimistic = new Map<string, Tl & { until: number }>();

const pad = (n?: number) => String(n ?? 0).padStart(2, '0');

type St = { id: number; streamType: number; selected?: boolean; displayTitle?: string; extendedDisplayTitle?: string; language?: string; title?: string };
type M = {
  type?: string;
  title?: string;
  grandparentTitle?: string;
  grandparentRatingKey?: string | number;
  parentIndex?: number;
  index?: number;
  thumb?: string;
  grandparentThumb?: string;
  duration?: number;
  Media?: { videoCodec?: string; Part?: { id: number; Stream?: St[] }[] }[];
};

export function trackLabel(s: St): string {
  return (s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `#${s.id}`).trim();
}

/** The parts of a Plex item the mini player shows (title, episode, picture, tracks). */
export function metaFromPlex(m: M): Omit<Meta, 'at'> {
  const ep = m.type === 'episode';
  const part = m.Media?.[0]?.Part?.[0];
  const streams = part?.Stream ?? [];
  const tracks = (type: number) => streams.filter((s) => s.streamType === type).map((s) => ({ id: s.id, label: trackLabel(s), selected: !!s.selected }));
  return {
    kind: ep ? 'episode' : 'movie',
    title: (ep ? m.grandparentTitle : m.title) ?? '',
    episode: ep ? `S${pad(m.parentIndex)}E${pad(m.index)}${m.title ? ` · ${m.title}` : ''}` : null,
    thumb: (ep ? (m.grandparentThumb ?? m.thumb) : m.thumb) ?? null,
    duration: m.duration ?? 0,
    partId: part?.id ?? null,
    subtitles: tracks(3),
    audio: tracks(2),
    showKey: ep && m.grandparentRatingKey != null ? String(m.grandparentRatingKey) : null,
    season: ep && Number.isInteger(m.parentIndex) ? m.parentIndex! : null,
    number: ep && Number.isInteger(m.index) ? m.index! : null,
    videoCodecs: (m.Media ?? []).map((x) => x.videoCodec).filter((c): c is string => typeof c === 'string' && !!c),
  };
}

async function meta(plex: PlexClient, ratingKey: string, fresh = false): Promise<Meta | null> {
  const c = metaCache.get(ratingKey);
  if (c && !fresh && Date.now() - c.at < 120_000) return c;
  const r = await plex.raw<{ MediaContainer: { Metadata?: M[] } }>(`/library/metadata/${ratingKey}`).catch(() => null);
  const m = r?.MediaContainer.Metadata?.[0];
  if (!m) return c ?? null;
  const v = { ...metaFromPlex(m), at: Date.now() };
  metaCache.set(ratingKey, v);
  if (metaCache.size > 50) metaCache.delete(metaCache.keys().next().value!);
  return v;
}

export { nextInOrder } from './next.ts';

/** The episodes before and after this one (cached 10 minutes). */
async function neighbours(plex: PlexClient, ratingKey: string, showKey: string | null): Promise<{ prev: string | null; next: string | null }> {
  if (!showKey) return { prev: null, next: null };
  const c = nextCache.get(ratingKey);
  if (c && Date.now() - c.at < 600_000) return c;
  const r = await plex.raw<{ MediaContainer: { Metadata?: { ratingKey: string | number; parentIndex?: number; index?: number }[] } }>(`/library/metadata/${showKey}/allLeaves`).catch(() => null);
  if (!r) return { prev: null, next: null };
  const list = (r.MediaContainer.Metadata ?? []).map((e) => ({ ...e, ratingKey: String(e.ratingKey) }));
  const v = { prev: prevInOrder(list, ratingKey), next: nextInOrder(list, ratingKey), at: Date.now() };
  nextCache.set(ratingKey, v);
  return v;
}


async function players(plex: PlexClient): Promise<Player[]> {
  if (playersCache && Date.now() - playersCache.at < 15_000) return playersCache.list;
  const list = await plex.players().catch(() => playersCache?.list ?? []);
  playersCache = { list, at: Date.now() };
  return list;
}

const slowConversions = new SlowConversions();
/**
 * The conversion note of the plays CineHarbor follows itself (Google Cast, AirPlay), as for an LG TV's: from Plex's own
 * session of the play, whose client is the play's session (`cineharbor-cast-<device>` / `cineharbor-airplay-<box>`).
 */
export function noteDirect(items: { player: string; via: 'cast' | 'airplay'; ratingKey: string; state: 'playing' | 'paused' | 'buffering'; time: number; at: number; duration: number; converting: NowPlaying['converting'] | null }[], sessions: unknown, now = Date.now()): void {
  for (const d of items) {
    const client = `cineharbor-${d.via === 'cast' ? 'cast' : 'airplay'}-${d.player.slice(d.player.indexOf(':') + 1)}`;
    d.converting = slowConversions.step(d.player, d.ratingKey, d.state, conversionOf(sessions, client, null, d.duration), now, d.time + (d.state === 'playing' ? Math.max(0, now - d.at) : 0), d.duration);
  }
}
/** Plex's list of running conversions as last read (null: Plex did not answer), and the read that is out. */
let runningKept: { list: unknown[] | null; at: number } | null = null;
let runningFlight: Promise<void> | null = null;
const RUNNING_EVERY_MS = 10_000;
const RUNNING_KEEP_MS = 30_000;
const RUNNING_LIMIT_MS = 3_000;
/**
 * Plex's list of running conversions, from memory: the player's status answer never waits for it. A read older
 * than ten seconds starts a new one in the background (one at a time, three seconds at most); a read that failed
 * forgets what was known (rule 6), and what is older than half a minute is not used.
 */
function runningConversions(plex: PlexClient, limitMs = RUNNING_LIMIT_MS): unknown[] | null {
  if (!runningFlight && (!runningKept || Date.now() - runningKept.at >= RUNNING_EVERY_MS)) {
    runningFlight = (async () => {
      let timer: NodeJS.Timeout | undefined;
      const asked = plex.raw<{ MediaContainer?: { TranscodeSession?: unknown } }>('/transcode/sessions').catch(() => null);
      const r = await Promise.race([asked, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), limitMs)))]).finally(() => clearTimeout(timer));
      const el = r?.MediaContainer?.TranscodeSession;
      runningKept = { list: r?.MediaContainer ? (Array.isArray(el) ? el : el ? [el] : []) : null, at: Date.now() };
      // The lesson about AV1 (tv/av1lesson.ts) uses this same read in the watcher's rounds.
      noteConversions(runningKept.list, runningKept.at);
    })()
      .catch(() => {})
      .finally(() => (runningFlight = null));
  }
  return runningKept && Date.now() - runningKept.at < RUNNING_KEEP_MS ? runningKept.list : null;
}
/** Ends when no read of Plex's list is out (for tests). */
export const conversionsSettled = async () => void (await runningFlight);
/** Forgets the list (for tests). */
export const forgetConversions = () => void (runningKept = null);

const tvOf = (state: StateStore, playerId: string) => tvRecords(state).find((t) => t.playerId === playerId) ?? null;
/** The TV a player belongs to, asking the TVs when two are the same model (before volume / power). */
const tvSure = (plex: PlexClient, state: StateStore, playerId: string, fresh: boolean) => resolvePlayerTv(state, playerId, fresh, false, plex).catch(() => tvOf(state, playerId));

/** Where a player is now, by the best source: a command just sent, the relay, or Plex's session. */
function position(playerId: string, session: Tl | null): Tl | null {
  const relay = relayTimeline(playerId);
  const opt = optimistic.get(playerId);
  if (opt && Date.now() < opt.until && !(relay && relay.at > opt.at + 1000)) return opt;
  return relay ?? session;
}

/**
 * Everything playing on a TV (or other Plex player) that can be controlled from here. With `engines`, each item
 * says where its page is (the mini player's link); without (a command finding what plays), `href` is null and the
 * engines are not asked.
 */
export async function nowPlaying(plex: PlexClient, state: StateStore, withVolumeFor?: string, engines?: Engines | null, log: (m: string) => void = () => {}): Promise<NowPlaying[]> {
  const list = await players(plex);
  type S = { ratingKey?: string | number; viewOffset?: number; duration?: number; Player?: { machineIdentifier?: string; state?: string; product?: string; platform?: string; address?: string; title?: string } };
  const sess = await plex.raw<{ MediaContainer: { Metadata?: S[] } }>('/status/sessions').catch(() => null);
  const fromSessions = new Map<string, Tl>();
  for (const s of sess?.MediaContainer.Metadata ?? []) {
    // Our own progress reports (cineharbor-tv-<player>) stand for that player.
    const id = s.Player?.machineIdentifier?.replace(/^cineharbor-tv-/, '');
    if (!id || s.ratingKey == null) continue;
    fromSessions.set(id, { state: s.Player?.state ?? 'playing', time: s.viewOffset ?? 0, duration: s.duration ?? 0, ratingKey: String(s.ratingKey), at: Date.now() });
  }
  const names = state.get<Record<string, string>>('tv.playerNames') ?? {};
  // Plex's own list of running conversions is used only for a player whose entries carry none (a TV that Core
  // follows is listed by Core's own progress reports). It comes from memory and is never waited for.
  const playing = list.filter((p) => position(p.id, fromSessions.get(p.id) ?? null));
  const running = sess && playing.some((p) => !saysConversion(sess, p.id)) ? runningConversions(plex) : null;
  const out: NowPlaying[] = [];
  for (const p of list) {
    // Turned off from the controls: whatever Plex still lists for it, nothing plays there (see relay.ts).
    if (isTurnedOff(p.id)) continue;
    const tl = position(p.id, fromSessions.get(p.id) ?? null);
    if (!tl || tl.state === 'stopped') continue;
    const m = await meta(plex, tl.ratingKey);
    if (!m) continue;
    noteItemFormats(tl.ratingKey, m.videoCodecs);
    // A title removed with its files while this viewing went on is not shown as playing (`removedNow`).
    if ((await removedNow(plex, state, [{ player: p.id, ratingKey: tl.ratingKey }], log)).size) continue;
    // Only an LG player can be one of the TVs (asking the TVs about a phone could link it to one).
    const lg = /lg/i.test(`${p.product} ${p.name}`);
    const tv = (lg ? await resolvePlayerTv(state, p.id, false, false, plex).catch(() => null) : null) ?? tvOf(state, p.id);
    const paired = !!tv?.clientKey;
    const item: NowPlaying = {
      player: p.id,
      tv: tv ? `lg:${tv.id}` : `plex:${p.id}`,
      name: tv ? displayName(tv) : names[p.id] || shortPlayerName(p.name),
      ratingKey: tl.ratingKey,
      kind: m.kind,
      title: m.title,
      episode: m.episode,
      thumb: m.thumb ? `/api/plex/thumb?path=${encodeURIComponent(m.thumb)}` : null,
      state: tl.state === 'paused' ? 'paused' : tl.state === 'buffering' ? 'buffering' : 'playing',
      time: tl.time,
      duration: tl.duration || m.duration,
      at: tl.at,
      subtitles: m.subtitles,
      audio: m.audio,
      canVolume: paired,
      canPower: paired,
      ...(await (async () => {
        const nb = m.kind === 'episode' ? await neighbours(plex, tl.ratingKey, m.showKey) : { prev: null, next: null };
        return { hasNext: !!nb.next, hasPrev: !!nb.prev };
      })()),
      resumingTo: relayResumeTo(p.id),
      autoNext: autoNextOn(p.id, state, tl.ratingKey),
      // An episode by its show's ids, a film by its own.
      // (The place the film is at now: the last reading, moved on by the time since while it plays.)
      converting: slowConversions.step(p.id, tl.ratingKey, tl.state, conversionOf(sess, p.id, running, tl.duration || m.duration), Date.now(), tl.time + (tl.state === 'playing' ? Math.max(0, Date.now() - tl.at) : 0), tl.duration || m.duration),
      href: engines ? await titlePage(plex, engines, { kind: m.kind, linkKey: m.kind === 'episode' ? m.showKey : tl.ratingKey, episode: m.episode }).catch(() => null) : null,
    };
    if (paired && withVolumeFor === p.id) item.volume = await volumeOf(tv!, false).catch(() => null);
    // A paired Apple TV it plays on, when the pairing matched its Plex player for certain: the mini player's
    // Remote button (P7-8). Not matched: none, and the remote is only on the Apple TV's card.
    const box = appleTvPairing.instance?.boxForPlayer({ product: p.product, address: p.address }) ?? null;
    if (box) {
      item.appleTv = box.id;
      // Its name as the card shows it, for the remote's title: the owner sees which box the keys go to.
      if (box.name) item.appleTvName = box.name;
      // Only a session that plays says the box is awake: Plex may keep listing a paused one of a box gone to sleep.
      if (item.state !== 'paused') appleTvPairing.instance?.notePlaying(box.id);
    }
    out.push(item);
  }
  // Plex for Apple TV is not among the players Plex can control (none was listed while Plex played on one, Nov 17):
  // a session of it that the pairing matches for certain is an item of its own, with the remote as its only control.
  const pairing = appleTvPairing.instance;
  for (const s of pairing ? (sess?.MediaContainer.Metadata ?? []) : []) {
    const pl = s.Player;
    const id = pl?.machineIdentifier;
    if (!id || s.ratingKey == null || list.some((p) => p.id === id) || out.some((x) => x.player === id)) continue;
    const box = pairing!.boxForPlayer({ product: pl?.product, address: pl?.address });
    if (!box) continue;
    // Only a session that plays says the box is awake (a paused one may outlive the box's sleep).
    if (pl?.state === 'playing' || pl?.state === 'buffering') pairing!.notePlaying(box.id);
    const ratingKey = String(s.ratingKey);
    const m = await meta(plex, ratingKey);
    if (!m) continue;
    // The box's own controls (atv-mini), when they run: Play/Pause, Stop, volume, Turn off, beside the Remote.
    const controls = (await import('./appletv/mini.ts')).appleTvMini.instance?.view(box.id) ?? null;
    out.push({
      player: id,
      tv: `plex:${id}`,
      name: box.name ?? shortPlayerName(pl?.title ?? 'Apple TV'),
      ratingKey,
      kind: m.kind,
      title: m.title,
      episode: m.episode,
      thumb: m.thumb ? `/api/plex/thumb?path=${encodeURIComponent(m.thumb)}` : null,
      state: pl?.state === 'paused' ? 'paused' : pl?.state === 'buffering' ? 'buffering' : 'playing',
      time: s.viewOffset ?? 0,
      duration: s.duration || m.duration,
      at: Date.now(),
      // Its subtitles and sounds are chosen in Plex on the box (the remote): not offered here.
      subtitles: controls ? [] : m.subtitles,
      audio: controls ? [] : m.audio,
      hasNext: false,
      hasPrev: false,
      autoNext: false,
      converting: null,
      ...(controls ? { via: 'atv' as const, ...controls } : { remoteOnly: true, canVolume: false, canPower: false }),
      appleTv: box.id,
      ...(box.name ? { appleTvName: box.name } : {}),
      href: engines ? await titlePage(plex, engines, { kind: m.kind, linkKey: m.kind === 'episode' ? m.showKey : ratingKey, episode: m.episode }).catch(() => null) : null,
    });
  }
  // The plays CineHarbor follows itself, by Google Cast and straight on an Apple TV (tv/directnow.ts): from Core's own
  // state, so any page shows them and can stop them; never asked of the device here.
  const { directPlays, liveSources } = await import('./directnow.ts');
  const direct = await directPlays(await liveSources(), async (ratingKey) => {
    const m = await meta(plex, ratingKey);
    if (!m) return null;
    const href = engines ? await titlePage(plex, engines, { kind: m.kind, linkKey: m.kind === 'episode' ? m.showKey : ratingKey, episode: m.episode }).catch(() => null) : null;
    return { kind: m.kind, title: m.title, episode: m.episode, thumb: m.thumb, duration: m.duration, href };
  }).catch(() => []);
  // The conversion note as for an LG TV's play, from Plex's own session of the play (its client is the play's
  // session, `cineharbor-cast-<device>` / `cineharbor-airplay-<box>`): Cast by HLS always goes through Plex's
  // conversion, and the note says what Plex does (the picture copied or converted, the sound, its speed).
  noteDirect(direct, sess);
  out.push(...direct);
  // AV1 on the TVs (tv/av1lesson.ts): learns from the reads made above. It asks Plex nothing.
  learnAv1(state, sess, Date.now(), undefined, running);
  return out;
}

// ---------- a title removed while it played ----------

/**
 * When each viewing was first seen (player and title → time): a viewing that began before a title's removal is
 * the one the removal took the files from. Seen by the mini player's looks and by viewing mode's rounds (every
 * 30 s). A viewing not seen for ten minutes is a new one when it shows again. Kept in the store too (state
 * `tv.playingSince`, written only when a new viewing is first seen), so a restart does not make an old viewing
 * look new.
 */
const PLAYING_SINCE = 'tv.playingSince';
const SINCE_GAP = 10 * 60_000;
const SINCE_KEEP = 12 * 3_600_000;
const sightings = new Map<string, { first: number; last: number }>();
const sinceRead = new WeakSet<object>();
function firstSeen(state: StateStore, player: string, ratingKey: string, now = Date.now()): number {
  if (!sinceRead.has(state)) {
    sinceRead.add(state);
    // Read back once: counted as seen now, so a viewing that goes on across a restart keeps its start.
    for (const [k, at] of Object.entries(state.get<Record<string, number>>(PLAYING_SINCE) ?? {})) if (typeof at === 'number' && now - at < SINCE_KEEP && !sightings.has(k)) sightings.set(k, { first: at, last: now });
  }
  const k = `${player}|${ratingKey}`;
  const e = sightings.get(k);
  if (e && now - e.last < SINCE_GAP) {
    e.last = now;
    return e.first;
  }
  sightings.set(k, { first: now, last: now });
  for (const [x, v] of sightings) if (now - v.last >= SINCE_GAP) sightings.delete(x);
  const kept: Record<string, number> = {};
  for (const [x, v] of sightings) kept[x] = v.first;
  try {
    state.set(PLAYING_SINCE, kept);
  } catch {
    // Kept in memory all the same: only a restart would lose it.
  }
  return now;
}

/** The viewings already left out (and told to stop): each is told once. */
const leftOut = new Set<string>();
/** This player's viewing of this title is one of a title removed with its files (left out, told to stop). */
export const isLeftOut = (player: string, ratingKey: string) => leftOut.has(`${player}|${ratingKey}`);

/**
 * Which of these viewings are of a title removed through CineHarbor with its files, begun before that removal
 * (the record `titleRemoved` writes, matched as Recently watched matches it): they are nobody watching, and the
 * mini player does not show them. Only the removal's own record leaves one out — never an engine that did not
 * answer, never a title that is merely not found — and a title added again and played after the removal is shown
 * like any other. The first time one is left out, its player is told to stop (the controls' stop, once) and
 * CineHarbor's own following of it ends, so nothing goes on reporting a removed title to Plex as playing.
 * Returns the left-out viewings as `player|ratingKey`.
 */
export async function removedNow(plex: PlexClient, state: StateStore, entries: { player: string; ratingKey: string }[], log: (m: string) => void = () => {}): Promise<Set<string>> {
  const out = new Set<string>();
  const now = Date.now();
  for (const x of entries) {
    const since = firstSeen(state, x.player, x.ratingKey, now);
    if (!anyRemoved(state)) continue;
    const m = await meta(plex, x.ratingKey);
    if (!m) continue;
    const at = await removedAt(plex, state, { kind: m.kind, linkKey: m.kind === 'episode' ? m.showKey : x.ratingKey });
    if (at === null || since > at) continue;
    const k = `${x.player}|${x.ratingKey}`;
    out.add(k);
    if (leftOut.has(k)) continue;
    leftOut.add(k);
    // The stop goes out only when the player itself says, now, that it plays this very item: a stale report
    // (CineHarbor's own, kept by Plex a while) or a start remembered in the store says nothing of what the TV plays
    // now, and a stop sent on it could end another film on that TV (a restart while another film plays there).
    const itself = await playsItself(plex, x.player, x.ratingKey);
    log(`Mini player: "${m.title}" was removed from the library with its files while it played (${x.player.slice(0, 8)}) — not shown as playing${itself ? '; its player is told to stop' : ''}, and no longer followed`);
    if (followingKey(x.player) === x.ratingKey) stopRelay(x.player);
    if (itself) stopPlayer(plex, x.player, null);
  }
  return out;
}

/** How old a followed TV's own reading may be and still say what it plays now (its relay reads every 5 s). */
const OWN_READING_FOR = 20_000;

/**
 * The player's OWN reading says, at this moment, that it plays this item, and nothing else plays on it: its timeline
 * through the relay that follows it (fresh), or else a session of its own in Plex (never CineHarbor's `cineharbor-tv-`
 * report for it). A player with any other session that is not stopped, of another item (its own, or CineHarbor's for
 * it), is sent no stop: the stop would end that one too (a leftover session of the removed film next to a live one).
 * Plex not answering: false (could not find out means do not).
 */
async function playsItself(plex: PlexClient, player: string, ratingKey: string): Promise<boolean> {
  type S = { ratingKey?: string | number; Player?: { machineIdentifier?: string; state?: string } };
  const sess = await plex.raw<{ MediaContainer?: { Metadata?: S[] } }>('/status/sessions').catch(() => null);
  const list = sess?.MediaContainer?.Metadata;
  if (!Array.isArray(list)) return false;
  const live = list.filter((s) => s.Player?.machineIdentifier?.replace(/^cineharbor-tv-/, '') === player && s.Player?.state !== 'stopped');
  if (live.some((s) => String(s.ratingKey) !== ratingKey)) return false;
  const tl = relayTimeline(player);
  if (tl && Date.now() - tl.at < OWN_READING_FOR) return tl.state !== 'stopped' && tl.ratingKey === ratingKey;
  return live.some((s) => s.Player?.machineIdentifier === player && String(s.ratingKey) === ratingKey);
}

/**
 * For "stop and remove" and for a removal that takes the files: every player that plays something now, with its
 * TV's name and this app's page of what it plays (null when that cannot be told, `pageWaitMs` at most). Read from
 * Plex's sessions — every player, also one that cannot be controlled from here — and from the TVs CineHarbor
 * follows (their own last reading first). Throws when Plex did not answer: then what plays cannot be told. Unlike
 * the mini player's look, nothing shown "as just done" counts (a stop sent a moment ago is not a stop seen), and a
 * title removed earlier is not left out. A TV the controls turned off is not playing.
 * Next to its page, each player carries Plex's own word about the item it plays (`item`: a film or an episode, the
 * key of the episode's show, its season and number — from the details Plex already gave for it; null when Plex said
 * nothing about the item): a player whose page cannot be told is judged by it ("stop and remove", docs 2.19 I3).
 */
export async function playingTitles(plex: PlexClient, state: StateStore, engines: Engines | null, pageWaitMs = 10_000): Promise<PlayingNow[]> {
  type S = { ratingKey?: string | number; Player?: { machineIdentifier?: string; state?: string; title?: string } };
  const sess = await plex.raw<{ MediaContainer?: { Metadata?: S[] } }>('/status/sessions');
  const box = sess?.MediaContainer;
  if (!box || (box.Metadata !== undefined && !Array.isArray(box.Metadata))) throw new Error('Plex sent no list of what plays'); // caught by the removal: never a remote command's answer
  const at = new Map<string, { ratingKey: string; title?: string }>();
  for (const s of box.Metadata ?? []) {
    const id = s.Player?.machineIdentifier?.replace(/^cineharbor-tv-/, '');
    if (!id || s.ratingKey == null || s.Player?.state === 'stopped') continue;
    at.set(id, { ratingKey: String(s.ratingKey), title: s.Player?.title });
  }
  // A followed TV's own reading is fresher than what Plex lists (Plex keeps CineHarbor's last report a while).
  for (const r of relaysNow()) {
    const tl = relayTimeline(r.playerId);
    if (tl && tl.state !== 'stopped') at.set(r.playerId, { ratingKey: tl.ratingKey, title: at.get(r.playerId)?.title });
  }
  const names = state.get<Record<string, string>>('tv.playerNames') ?? {};
  const out: PlayingNow[] = [];
  for (const [player, x] of at) {
    if (isTurnedOff(player)) continue;
    const tv = tvOf(state, player);
    const name = tv ? displayName(tv) : names[player] || shortPlayerName(x.title ?? player);
    const m = await meta(plex, x.ratingKey);
    const href = m && engines ? await titlePage(plex, engines, { kind: m.kind, linkKey: m.kind === 'episode' ? m.showKey : x.ratingKey, episode: m.episode }, pageWaitMs).catch(() => null) : null;
    out.push({ player, name, ratingKey: x.ratingKey, page: pageOf(href), item: m ? { kind: m.kind, showKey: m.showKey, season: m.season, episode: m.number } : null });
  }
  return out;
}

/** One player that plays something now, as `playingTitles` gives it. */
export type PlayingNow = {
  player: string;
  name: string;
  ratingKey: string;
  page: { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number } | null;
  item: { kind: 'movie' | 'episode'; showKey: string | null; season: number | null; episode: number | null } | null;
};

/** `/movies/5` → a film; `/tv/7?season=1&episode=2` → that episode of a show; anything else → null. */
export function pageOf(href: string | null): { kind: 'movie' | 'tv'; id: number; season?: number; episode?: number } | null {
  const m = href ? /^\/(movies|tv)\/(\d+)(?:\?season=(\d+)&episode=(\d+))?$/.exec(href) : null;
  if (!m) return null;
  return { kind: m[1] === 'movies' ? 'movie' : 'tv', id: Number(m[2]), ...(m[3] ? { season: Number(m[3]), episode: Number(m[4]) } : {}) };
}

// ---------- LG connection (volume, power) ----------

const lgPool = new Map<string, { c: LgTv; timer?: NodeJS.Timeout }>();
/** The connection being opened to each TV now (one at a time per TV). */
const lgOpening = new Map<string, Promise<LgTv>>();

/**
 * The kept connection to a paired LG TV, for the TV's remote in Settings (tv/lgremote.ts): the same one the volume and
 * power use, so a TV has one control connection from Core at a time. Opened through `openLg` (never a stale address).
 */
export const lgShared = (tv: TvRecord): Promise<LgTv> => lgConn(tv, true);
/** The kept connection let go (it stopped answering): the next use opens a new one. */
export function lgDrop(tvId: string): void {
  lgPool.get(tvId)?.c.close();
  lgPool.delete(tvId);
}

async function lgConn(tv: TvRecord, search = true): Promise<LgTv> {
  const have = lgPool.get(tv.id);
  const keep = (c: LgTv) => {
    const e = lgPool.get(tv.id);
    if (e?.timer) clearTimeout(e.timer);
    // Close after two quiet minutes (the next command opens a new one).
    const timer = setTimeout(() => {
      c.close();
      lgPool.delete(tv.id);
    }, 120_000);
    timer.unref?.();
    lgPool.set(tv.id, { c, timer });
    return c;
  };
  if (have?.c.isOpen) return keep(have.c);
  // An opening already under way (the remote, the volume and the power can ask at the same moment): shared, so the TV
  // has one connection from Core and none is left behind unclosed (two openings each kept the last, the first leaked).
  const going = lgOpening.get(tv.id);
  if (going) return going;
  have?.c.close();
  // At its saved address; when nobody answers there (or another TV does), once more at a new one a search finds
  // (tv/lgaddress.ts), with that record's own key. Not for the mini player's volume read (`search` false): it keeps to
  // the look's own time.
  const p = openLg(tv, search ? 16_000 : 12_000, { search, registerMs: 8000 }).then(({ c }) => keep(c));
  lgOpening.set(tv.id, p);
  const done = () => {
    if (lgOpening.get(tv.id) === p) lgOpening.delete(tv.id);
  };
  p.then(done, done);
  return p;
}

/**
 * Turns off a paired LG TV by its id (Settings → TVs): the mini player's "Turn off the TV" for a play by Google Cast or
 * on an Apple TV whose path to the screen leads to it (section 10.32). True when the TV took the order.
 */
export async function turnOffLgTv(state: StateStore, tvId: string, log: (m: string) => void = () => {}): Promise<boolean> {
  const tv = tvRecords(state).find((t) => t.id === tvId);
  if (!tv?.clientKey) return false;
  try {
    await lgRequest(tv, 'ssap://system/turnOff');
  } catch {
    return false;
  }
  lgPool.get(tv.id)?.c.close();
  lgPool.delete(tv.id);
  log(`Mini player: turned off ${displayName(tv)}, the TV of a play's path to the screen`);
  return true;
}

/** `signal`: a request given up on by its asker is never sent, nor sent again (looked at before each try). */
async function lgRequest<T = Record<string, unknown>>(tv: TvRecord, uri: string, payload: Record<string, unknown> = {}, search = true, signal?: AbortSignal): Promise<T> {
  const send = async () => {
    const c = await lgConn(tv, search);
    signal?.throwIfAborted();
    return c.request<T>(uri, payload, 5000);
  };
  try {
    return await send();
  } catch (err) {
    if (signal?.aborted) throw err;
    // A stale connection: once more on a new one.
    lgPool.get(tv.id)?.c.close();
    lgPool.delete(tv.id);
    return send();
  }
}

/** Old and new webOS answer differently. */
export function parseVolume(r: { volume?: number; muted?: boolean; volumeStatus?: { volume?: number; muteStatus?: boolean } }): { level: number; muted: boolean } | null {
  const level = r.volumeStatus?.volume ?? r.volume;
  if (typeof level !== 'number' || level < 0) return null;
  return { level, muted: !!(r.volumeStatus?.muteStatus ?? r.muted) };
}

async function volumeOf(tv: TvRecord, search = true) {
  return parseVolume(await lgRequest(tv, 'ssap://audio/getVolume', {}, search));
}

/**
 * After "turn off": asks the TV whether it is off, and writes the answer to the log. `openTv`: the connection to the
 * TV (a test hands a stand-in).
 */
export async function confirmOff(tv: TvRecord, log: (m: string) => void, attempt = 1, playerId?: string, openTv: (ip: string) => Pick<LgTv, 'connect' | 'register' | 'request' | 'close'> = (ip) => new LgTv(ip)): Promise<void> {
  // Its saved address is another TV's now (tv/lgaddress.ts): nothing to ask there, and its key never goes there.
  if (tv.ipStale) return;
  const c = openTv(tv.ip);
  let on = false;
  try {
    await c.connect(3000);
    await c.register(tv.clientKey, 4000);
    const r = await c.request<{ state?: string }>('ssap://com.webos.service.tvpower/power/getPowerState', {}, 3000).catch(() => null);
    const st = r?.state ?? 'unknown';
    on = /^active$/i.test(st);
    if (!on) log(`Mini player: ${displayName(tv)} (${tv.ip}) is off (TV says: ${st})`);
    else if (attempt < 3) {
      // Still on: some TVs take a while to switch off, or missed the command — say it once more.
      log(`Mini player: ${displayName(tv)} (${tv.ip}) still on — turning it off again`);
      await c.request('ssap://system/turnOff', {}, 4000).catch(() => null);
    } else {
      log(`Mini player: ${displayName(tv)} (${tv.ip}) is STILL ON after turning off 3 times`);
      // It did not go off: what it plays is shown again.
      if (playerId) clearTurnedOff(playerId, Date.now(), true);
    }
  } catch {
    log(`Mini player: ${displayName(tv)} (${tv.ip}) is off (no longer answering)`);
  } finally {
    c.close();
  }
  if (on && attempt < 3) setTimeout(() => void confirmOff(tv, log, attempt + 1, playerId, openTv), 10_000).unref?.();
}

// ---------- volume: presses in a row become one change ----------

const pendingVolume = new Map<string, { delta: number; waiters: ((v: { level: number; muted: boolean } | null) => void)[] }>();

/**
 * One volume press. Held or pressed fast (the phone's volume button sends many), the presses of the
 * next third of a second are added up and sent to the TV as one change — quicker and smoother than
 * one TV request per press. Every press gets back the resulting volume.
 */
export function bumpVolume(tv: TvRecord, step: 1 | -1, log: (m: string) => void = () => {}, send = sendVolume, waitMs = 350): Promise<{ level: number; muted: boolean } | null> {
  return new Promise((resolve) => {
    let p = pendingVolume.get(tv.id);
    if (!p) {
      const mine = { delta: 0, waiters: [] as ((v: { level: number; muted: boolean } | null) => void)[] };
      pendingVolume.set(tv.id, mine);
      p = mine;
      setTimeout(() => {
        pendingVolume.delete(tv.id);
        void send(tv, mine.delta, log).then(
          (v) => mine.waiters.forEach((w) => w(v)),
          () => mine.waiters.forEach((w) => w(null)),
        );
      }, waitMs);
    }
    p.delta += step;
    p.waiters.push(resolve);
  });
}

async function sendVolume(tv: TvRecord, delta: number, log: (m: string) => void) {
  if (delta === 0) return volumeOf(tv).catch(() => null);
  // Always the level asked outright, never "one up": a request sent again after a lost answer (lgRequest's second try)
  // would move the volume twice (the check of 5be77c64).
  const cur = await volumeOf(tv);
  if (cur) await lgRequest(tv, 'ssap://audio/setVolume', { volume: Math.max(0, Math.min(100, cur.level + delta)) });
  const v = await volumeOf(tv).catch(() => null);
  log(`Mini player: volume ${delta > 0 ? '+' : ''}${delta} on ${displayName(tv)}${v ? ` → ${v.level}` : ''}`);
  return v;
}

/**
 * The LG TV's own volume for the mini player of a play by Google Cast or AirPlay whose path to the screen leads to it
 * (tv/pathvolume.ts, cast-lgvol): the level set outright (safe to send again), or the mute; the level read back.
 * Through the kept connection (`lgConn`: never to a stale address). Null: the TV did not take it, or the step was given
 * up on (`signal`): then nothing is sent.
 */
export async function lgVolumeSet(tv: TvRecord, level: number, signal: AbortSignal): Promise<{ level: number; muted: boolean } | null> {
  if (!tv.clientKey || signal.aborted) return null;
  try {
    await lgRequest(tv, 'ssap://audio/setVolume', { volume: Math.max(0, Math.min(100, Math.round(level))) }, true, signal);
  } catch {
    return null;
  }
  return volumeOf(tv).catch(() => null);
}
export async function lgVolumeMute(tv: TvRecord, muted: boolean, signal: AbortSignal): Promise<{ level: number; muted: boolean } | null> {
  if (!tv.clientKey || signal.aborted) return null;
  try {
    await lgRequest(tv, 'ssap://audio/setMute', { mute: muted }, true, signal);
  } catch {
    return null;
  }
  return volumeOf(tv).catch(() => null);
}
/** The LG TV's level now, for the mini player's number (no search for a moved TV: it keeps to the look's time). */
export async function lgVolumeRead(tv: TvRecord): Promise<{ level: number; muted: boolean } | null> {
  if (!tv.clientKey) return null;
  return volumeOf(tv, false).catch(() => null);
}

// ---------- commands ----------

/**
 * The stop of the controls: no next episode after it, the stop command, no more automatic jump, shown as stopped
 * until the TV confirms it, and a look at the TV in a moment. `now`: what it played (for the position shown).
 */
function stopPlayer(plex: PlexClient, playerId: string, now: { time: number; duration: number; ratingKey: string } | null) {
  stoppedByViewer(playerId);
  void plex.playerCommand(playerId, '/player/playback/stop?type=video').catch(() => {});
  userControlled(playerId, 'seek');
  optimistic.set(playerId, { state: 'stopped', time: now?.time ?? 0, duration: now?.duration ?? 0, ratingKey: now?.ratingKey ?? '', at: Date.now(), until: Date.now() + 8000 });
  setTimeout(() => pokeRelay(playerId), 2000).unref?.();
}

export type Action = 'play' | 'pause' | 'seek' | 'skip' | 'stop' | 'subtitle' | 'audio' | 'volume' | 'mute' | 'next' | 'prev' | 'power' | 'autonext';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends a command to what a player is playing. The LG Plex app rarely answers (the command still
 * arrives), so commands are not waited for; the page shows the result at once and the TV's real
 * position a moment later.
 */
/**
 * How long Core may take to hand a quick press of the mini player to Plex or the TV; past it the press is dropped.
 * Shorter than the page's own wait (6 s, web/src/pollflight.ts): the answer "not sent" must reach the page first.
 */
const PRESS_MS = 3_000;
/** The presses that are sent at once or not at all. */
const QUICK_PRESSES = ['play', 'pause', 'seek', 'skip', 'stop', 'subtitle', 'volume', 'mute'];
/** A seek or a skip is taken only from a panel that read the position this recently. */
export const STALE_SEEK_MS = 15_000;

export async function control(plex: PlexClient, state: StateStore, playerId: string, action: Action, value: unknown, log: (m: string) => void = () => {}, press: { age?: number; limitMs?: number } = {}): Promise<{ ok: true; volume?: { level: number; muted: boolean } | null }> {
  // A jump is counted from where the panel shows the title to be. A panel that has not heard from home for a
  // while shows an old place (on Nov 15: a seek "to 2 h 12 min" pressed on a panel minutes out of date): refused.
  // `age`: how long ago the panel last read the position, by its own clock; a page that does not say is taken as before.
  if ((action === 'seek' || action === 'skip') && typeof press.age === 'number' && press.age > STALE_SEEK_MS) throw new Error('stale_position');
  // A quick press is handed to Plex or to the TV within three seconds of reaching Core, or it is dropped and
  // answered `not_sent`: handed over later it would land on a title, or a place, the owner no longer means, after
  // his page had already told him it did not go. The three seconds cover everything up to the hand-over (finding
  // what plays, which TV it is, the file's tracks); once handed over it is "sent", and its answer is waited for.
  // (Turning the TV off, another episode, the sound track and "next by itself" take their time, as before.)
  let dropped = false;
  let handed = false;
  /** Called right before a command leaves Core: refuses when the press was already answered "not sent". */
  const hand = () => {
    if (dropped) throw new Error('not_sent');
    handed = true;
  };
  const work = controlWork(plex, state, playerId, action, value, log, hand);
  if (!QUICK_PRESSES.includes(action)) return work;
  work.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const late = await Promise.race([work.then(() => false, () => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), press.limitMs ?? PRESS_MS)))]).finally(() => clearTimeout(timer));
  if (late && !handed) {
    dropped = true;
    throw new Error('not_sent');
  }
  return work;
}

async function controlWork(plex: PlexClient, state: StateStore, playerId: string, action: Action, value: unknown, log: (m: string) => void, hand: () => void): Promise<{ ok: true; volume?: { level: number; muted: boolean } | null }> {
  // What it plays (not needed for volume: a held button sends many presses, each must be quick).
  const now = action === 'volume' || action === 'mute' ? undefined : (await nowPlaying(plex, state)).find((x) => x.player === playerId);
  // Volume and power go to the TV itself: be sure which TV it is (same-model TVs). Asked again before turning off.
  const tv = action === 'power' ? await tvSure(plex, state, playerId, true) : action === 'volume' || action === 'mute' ? await tvSure(plex, state, playerId, false) : tvOf(state, playerId);
  const est = now ? Math.min(now.duration || Infinity, now.time + (now.state === 'playing' ? Date.now() - now.at : 0)) : 0;
  const cmd = (path: string) => {
    hand();
    void plex.playerCommand(playerId, path).catch(() => {});
  };
  const show = (what: 'seek' | 'pause' | 'play', patch: Partial<Tl>) => {
    if (!now) return;
    const tl = { state: now.state as string, time: est, duration: now.duration, ratingKey: now.ratingKey, ...patch, at: Date.now() };
    optimistic.set(playerId, { ...tl, until: Date.now() + 6000 });
    userControlled(playerId, what, tl);
  };
  // Ask the TV where it really is in a moment (after it has acted).
  const recheck = () => setTimeout(() => pokeRelay(playerId), 2000).unref?.();
  const seekTo = (ms: number) => {
    const to = Math.max(0, Math.min(Math.floor(ms), (now?.duration ?? Infinity) - 5000));
    cmd(`/player/playback/seekTo?offset=${to}&type=video`);
    show('seek', { time: to });
    recheck();
  };

  switch (action) {
    case 'play':
      cmd('/player/playback/play?type=video');
      show('play', { state: 'playing' });
      recheck();
      break;
    case 'pause':
      cmd('/player/playback/pause?type=video');
      show('pause', { state: 'paused' });
      recheck();
      break;
    case 'seek':
      seekTo(Number(value));
      break;
    case 'skip':
      seekTo(est + Number(value) * 1000);
      break;
    case 'autonext':
      setAutoNext(playerId, value !== false, state, now?.ratingKey);
      log(`Mini player: next episode by itself ${value !== false ? 'on' : 'off'}${now ? ` (${now.name})` : ''}`);
      break;
    case 'stop':
      hand();
      stopPlayer(plex, playerId, now ? { time: est, duration: now.duration, ratingKey: now.ratingKey } : null);
      break;
    case 'subtitle':
    case 'audio': {
      if (!now) throw new Error('nothing_playing');
      const id = Number(value);
      const m = await meta(plex, now.ratingKey);
      const field = action === 'subtitle' ? 'subtitleStreamID' : 'audioStreamID';
      cmd(`/player/playback/setStreams?${field}=${id}&type=video`);
      // Also for Plex itself: kept for the next time this file plays (on any device).
      if (m?.partId) {
        await plex.setPartStreams(m.partId, { [field]: id }).catch(() => {});
        // The viewer's own choice (or "off") is never replaced by the automatic Hebrew/English pick.
        if (action === 'subtitle') subtitleMemory(state).set(m.partId, id === 0 ? -1 : -2);
      }
      await meta(plex, now.ratingKey, true);
      log(`Mini player: ${action === 'subtitle' ? (id ? 'subtitles changed' : 'subtitles off') : 'audio track changed'} on ${now.name}`);
      break;
    }
    case 'volume':
    case 'mute': {
      hand();
      if (!tv?.clientKey) {
        if (action === 'volume' && typeof value === 'number') cmd(`/player/playback/setParameters?volume=${Math.round(value)}&type=video`);
        return { ok: true };
      }
      if (action === 'mute') {
        await lgRequest(tv, 'ssap://audio/setMute', { mute: !!value });
        return { ok: true, volume: await volumeOf(tv).catch(() => null) };
      }
      if (value === 'up' || value === 'down') return { ok: true, volume: await bumpVolume(tv, value === 'up' ? 1 : -1, log) };
      await lgRequest(tv, 'ssap://audio/setVolume', { volume: Math.max(0, Math.min(100, Math.round(Number(value)))) });
      return { ok: true, volume: await volumeOf(tv).catch(() => null) };
    }
    case 'next':
    case 'prev': {
      if (!now) throw new Error('nothing_playing');
      const m = await meta(plex, now.ratingKey);
      const nb = await neighbours(plex, now.ratingKey, m?.showKey ?? null);
      const next = action === 'next' ? nb.next : nb.prev;
      if (!next) throw new Error(action === 'next' ? 'no_next_episode' : 'no_prev_episode');
      const server = await plex.machineId();
      log(`Mini player: ${action === 'next' ? 'next' : 'previous'} episode on ${now.name}`);
      // Takes a few seconds (subtitles, the TV): the page sees it start.
      void playOnTv(state, plex, now.tv, next, server, log).catch((err) => log(`Mini player: next episode failed: ${err instanceof Error ? err.message : err}`));
      break;
    }
    case 'power': {
      if (!tv?.clientKey) throw new Error('tv_not_paired');
      stoppedByViewer(playerId);
      // Stop first, so the position is saved in Plex.
      if (now) {
        cmd('/player/playback/stop?type=video');
        await sleep(1500);
      }
      await lgRequest(tv, 'ssap://system/turnOff');
      // From this moment it is not shown as playing: Plex goes on listing its last session a while.
      markTurnedOff(playerId);
      lgPool.get(tv.id)?.c.close();
      lgPool.delete(tv.id);
      log(`Mini player: turned off ${displayName(tv)} (${tv.ip})`);
      // Make sure (for the log): a moment later, is it really off?
      const target = tv;
      setTimeout(() => void confirmOff(target, log, 1, playerId), 6000).unref?.();
      break;
    }
    default:
      throw new Error('bad_action');
  }
  return { ok: true };
}
