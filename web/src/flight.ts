/**
 * Offline copies for a flight, the page's side (Core: core/src/offline/offline.ts; the Android app copies them and plays
 * them with no internet). The plain rules here, without React, so they are tested from core/test/flight.test.ts.
 */
import { appBridge, type AppBridge } from './app/androidApp.ts';

/** About 0.8 GB per hour of film: the size of the smaller copy the Mac makes (the measure of 1 December 2026). */
export const BYTES_PER_SEC = 0.8e9 / 3600;
/** Room the phone keeps free beyond the copies (the app checks the same before it copies). */
export const PHONE_MARGIN = 2e9;
/** "The next N not watched": the number the sheet starts at, and its limits. */
export const NEXT_DEFAULT = 5;
export const NEXT_MAX = 30;
/** Undo after a delete on the page (the owner dislikes confirmations): the delete is sent only after this. */
export const UNDO_MS = 10_000;
/** At most this many titles in one ask (Core's ASK_MAX, routes/offline.ts): a whole long season fits. */
export const ASK_MAX = 200;

export type FlightPhase = 'asked' | 'preparing' | 'prepared' | 'on_device' | 'watched' | 'failed';
export type FlightHeld = 'viewing' | 'stop_everything' | 'library_move' | 'plex' | 'ssd_missing' | 'ssd_full' | 'no_ssd';

/** One item of the phone's list, as Core sends it (GET /api/offline). */
export interface FlightItem {
  id: string;
  kind: 'movie' | 'episode';
  ratingKey: string;
  tmdbId?: number;
  showTitle?: string;
  title: string;
  season?: number;
  episode?: number;
  durationSec: number;
  posterUrl: string;
  phase: FlightPhase;
  progress: number;
  sizeBytes?: number;
  why?: string;
  held?: FlightHeld;
  deviceId: string;
  askedAt: number;
  preparedAt?: number;
  onDeviceAt?: number;
  watchedAt?: number;
  positionMs?: number;
  /** The title's own page in CineHarbor: the film's, or its show's at that episode (missing while not known). */
  page?: string;
  /** `version`: changes when the Mac's file does (Core 0.9.370+); `at`: since when this version is listed. */
  subtitles: { lang: 'he' | 'en'; url: string; version?: string; at?: number }[];
  /** Subtitles still coming from the reading of the film's picture subtitles (docs 11.28 F16; missing from an older Core). */
  subsComing?: { lang: 'he' | 'en'; state: 'reading' | 'translating' | 'failed'; why?: string; from?: 'pictures' }[];
  /** The versions of the subtitles this phone already took (Core 0.9.375+). */
  subsGot?: Partial<Record<'he' | 'en', string>>;
}

/** Where an item's poster and title lead: the title's page as Core gave it, and only a film's or a show's page. */
export function pageLink(it: Pick<FlightItem, 'page'>): string | null {
  const p = it.page;
  return p && /^\/(movies|tv)\/\d+(\?season=\d+(&episode=\d+)?)?$/.test(p) ? p : null;
}

/** One copying run of the phone, as far as the page needs it (the app's offlineStatus, or Core's `phone.lastRun`). */
export interface PhoneRun {
  at: number;
  end: string;
  copied: number;
}

export interface FlightList {
  ssd: { connected: boolean; freeBytes: number | null } | null;
  device: { id: string; name?: string } | null;
  items: FlightItem[];
  /** The asking phone's last copying run, as it told Core (Core 0.9.368 and later). */
  phone?: { lastRun?: PhoneRun };
}

/** The phone's copying now (app 1.9.1 and later): a run under way, the item it copies and how far, and the last run. */
export interface PhoneStatus {
  running: boolean;
  item: string | null;
  share: number | null;
  last: PhoneRun | null;
  /** The phone's network now (app 1.9.3): wifi, ethernet, cellular, roaming, other, none. */
  net?: string;
}

/** A film or an episode the sheet can offer (GET /api/offline/choices). */
export interface FlightChoice {
  kind: 'movie' | 'episode';
  ratingKey: string;
  title: string;
  season?: number;
  episode?: number;
  durationSec: number;
  watched: boolean;
}

/** The app's offline part (app 1.9 and later): null in a browser, or in an older app. */
export type FlightBridge = AppBridge & {
  offlineSupported(): boolean;
  offlineDeviceId(): string;
  offlineFreeBytes(): number | string;
  offlineOpen(): void;
  offlineSync(): void;
  /** App 1.9.1 and later. */
  offlineStatus?(): string;
  /** App 1.9.3 and later: the offline player on that item; false when it is not on this phone. */
  offlinePlay?(id: string): boolean;
  /** App 1.9.3 and later: the owner's tap "Copy on mobile data" for that item; false when the phone does not know it yet. */
  offlineCopyOnMobile?(id: string): boolean;
  offlineStopMobile?(id: string): void;
  /** The ids allowed on mobile data (a JSON list). */
  offlineMobileAllowed?(): string;
};
export function flightBridge(): FlightBridge | null {
  const b = appBridge() as Partial<FlightBridge> | null;
  try {
    return b && typeof b.offlineSupported === 'function' && b.offlineSupported() && typeof b.offlineDeviceId === 'function' ? (b as FlightBridge) : null;
  } catch {
    return null;
  }
}

/** The phone's free room as the app says it (null: not said). */
export function phoneFree(b: FlightBridge | null): number | null {
  if (!b || typeof b.offlineFreeBytes !== 'function') return null;
  try {
    const n = Number(b.offlineFreeBytes());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** The phone's copying now, as the app says it; null for an app that does not say (1.9.0) or an answer not understood. */
export function phoneStatus(b: FlightBridge | null): PhoneStatus | null {
  if (!b || typeof b.offlineStatus !== 'function') return null;
  try {
    const v = JSON.parse(b.offlineStatus()) as Partial<PhoneStatus> | null;
    if (!v || typeof v.running !== 'boolean') return null;
    const last = v.last && typeof v.last.at === 'number' && typeof v.last.end === 'string' ? { at: v.last.at, end: v.last.end, copied: Number(v.last.copied) || 0 } : null;
    return { running: v.running, item: typeof v.item === 'string' ? v.item : null, share: typeof v.share === 'number' ? v.share : null, last, ...(typeof v.net === 'string' ? { net: v.net } : {}) };
  } catch {
    return null;
  }
}

/** Why a run stopped, as the page can say it (the app's codes; any other is "something went wrong"). */
export const RUN_ENDS = ['copied', 'nothing_to_copy', 'busy', 'paused', 'no_wifi', 'no_address', 'old_core', 'sign_in', 'list_failed', 'no_room', 'copy_failed', 'stopped', 'error', 'roaming'] as const;
/** "Copied 3 just now": a run that copied, within two minutes. */
export const JUST_NOW_MS = 2 * 60_000;

/**
 * The line under "Copy now" (2 December 2026: the tap said nothing, and a copy seven minutes late looked like nothing):
 * starting (tapped, the phone has not begun yet), copying now, copied N just now, or the last try's time and why it
 * stopped. `tappedAt`: when "Copy now" was tapped on this page. The app's own status first (it is the phone's, now),
 * else the last run the phone told Core.
 */
export function copyLine(status: PhoneStatus | null, fromCore: PhoneRun | undefined, tappedAt: number | null, now: number): { key: string; values?: Record<string, unknown> } | null {
  const last = status?.last ?? fromCore ?? null;
  if (status?.running) return { key: 'flight.copyingNow' };
  if (tappedAt !== null && now - tappedAt < 30_000 && (!last || last.at < tappedAt - 5_000)) return { key: 'flight.copyStarting' };
  if (!last) return null;
  if (last.end === 'copied' && last.copied > 0 && now - last.at < JUST_NOW_MS) return { key: 'flight.copiedNow', values: { count: last.copied } };
  const why = (RUN_ENDS as readonly string[]).includes(last.end) ? last.end : 'error';
  return { key: 'flight.lastTry', values: { at: new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), why: `flight.end.${why}` } };
}

/** A request about the phone's list: it carries the phone's own id, so Core answers for this phone. */
export function flightFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const id = flightBridge()?.offlineDeviceId() ?? '';
  return fetch(path, { ...init, headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string>), 'x-cineharbor-device': id } });
}

export const sizeOf = (durationSec: number) => Math.max(0, durationSec) * BYTES_PER_SEC;

/**
 * "The next N not watched": from the episode after the last one watched (in order), the first N not watched; with no
 * such episode after it (the end of the show watched), from the first not watched at all.
 */
export function nextUnwatched(eps: FlightChoice[], n: number, taken?: Set<string>): FlightChoice[] {
  const order = [...eps].sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
  let last = -1;
  order.forEach((e, i) => e.watched && (last = i));
  const after = order.slice(last + 1).filter((e) => !e.watched);
  // Those already on the phone list are skipped (5 Dec 2026: the same five showed again as "Take 0").
  return (after.length ? after : order.filter((e) => !e.watched)).filter((e) => !taken?.has(e.ratingKey)).slice(0, Math.max(0, n));
}

/** Will these fit on the phone with its margin? null: the phone did not say its free room. */
export function fits(free: number | null, bytes: number): boolean | null {
  return free === null ? null : bytes + PHONE_MARGIN <= free;
}

/** Still on the way to the phone (the Home row is shown while any is). */
export const onTheWay = (it: FlightItem) => it.phase === 'asked' || it.phase === 'preparing' || it.phase === 'prepared';

/** "Ready for the flight?": all on the phone, or how many are still on their way and the furthest-back step. */
/** `ready`: everything that can still come is on the phone; `failed`: how many could not be prepared (said beside it). */
export function readiness(items: FlightItem[]): { ready: boolean; left: number; waitingForWifi: number; preparing: number; failed: number } {
  const live = items.filter((x) => x.phase !== 'failed');
  return {
    ready: live.length > 0 && live.every((x) => x.phase === 'on_device' || x.phase === 'watched'),
    left: live.filter(onTheWay).length,
    waitingForWifi: live.filter((x) => x.phase === 'prepared').length,
    preparing: live.filter((x) => x.phase === 'asked' || x.phase === 'preparing').length,
    failed: items.length - live.length,
  };
}

/** The i18n key and values of an item's state line. */
export function phaseLine(it: FlightItem): { key: string; values?: Record<string, unknown> } {
  if (it.phase === 'preparing') return { key: 'flight.phase.preparing', values: { p: Math.round(it.progress * 100) } };
  if (it.phase === 'failed') return { key: `flight.why.${['not_in_plex', 'source_gone', 'plex_refused', 'plex_failed', 'too_long'].includes(it.why ?? '') ? it.why : 'other'}` };
  return { key: `flight.phase.${it.phase}` };
}

/** The bytes the copies take on the phone (what it already has). */
export const onPhoneBytes = (items: FlightItem[]) => items.filter((x) => x.phase === 'on_device' || x.phase === 'watched').reduce((a, x) => a + (x.sizeBytes ?? 0), 0);

/** English and numbers inside a Hebrew sentence kept apart (first-strong isolate), or the punctuation jumps. */
export const iso = (s: string) => `\u2068${s}\u2069`;

/** A size in plain words: MB under 1 GB, one decimal under 10 GB. */
export function sizeText(bytes: number): string {
  const gb = bytes / 1e9;
  // Nothing is 0 MB; a little is at least 1 MB (never "0 MB" for a file that is there).
  if (bytes <= 0) return '0 MB';
  if (gb < 1) return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  return `${gb.toFixed(gb < 10 ? 1 : 0)} GB`;
}

/** "S01E04", for the page (always left to right). */
export const episodeCode = (season?: number, episode?: number) => `S${String(season ?? 0).padStart(2, '0')}E${String(episode ?? 0).padStart(2, '0')}`;

/** On this phone: it can be played now in the app's offline player. */
export const onPhone = (it: FlightItem) => it.phase === 'on_device' || it.phase === 'watched';

/**
 * Plays a copy on the phone (the owner, 2 December 2026: "not through the app's list"): the app's offline player on that
 * item (app 1.9.3); an older app, or one that says it does not have it, opens its "On the phone" screen instead.
 */
export function playOnPhone(b: FlightBridge | null, id: string): 'played' | 'opened' | 'none' {
  if (!b) return 'none';
  try {
    if (typeof b.offlinePlay === 'function' && b.offlinePlay(id) === true) return 'played';
    b.offlineOpen();
    return 'opened';
  } catch {
    return 'none';
  }
}

/**
 * The film or the episode of a title's page that can be played on this phone: the film by its TMDB id (else its
 * title); of a show, the first episode on the phone not watched (else the first on the phone), in order.
 */
/**
 * What the page offers beside "Play on the phone" (the owner, 5 Dec 2026: a film already on the phone needs no second
 * take): a film on the phone offers nothing, one on its way says so, a show with episodes on the phone offers "Take more".
 */
export function takeOffer(items: FlightItem[], kind: 'movie' | 'show', q: { tmdb?: number | null; title: string }): 'take' | 'more' | 'onWay' | 'none' {
  const live = items.filter((x) => x.phase !== 'failed');
  if (kind === 'movie') {
    const it = live.find((x) => x.kind === 'movie' && ((q.tmdb != null && x.tmdbId === q.tmdb) || (x.tmdbId == null && x.title === q.title)));
    return !it ? 'take' : onPhone(it) ? 'none' : 'onWay';
  }
  return live.some((x) => x.kind === 'episode' && x.showTitle === q.title) ? 'more' : 'take';
}

export function playableFor(items: FlightItem[], kind: 'movie' | 'show', q: { tmdb?: number | null; title: string }): FlightItem | null {
  const mine = items.filter(onPhone);
  if (kind === 'movie') return mine.find((x) => x.kind === 'movie' && ((q.tmdb != null && x.tmdbId === q.tmdb) || (x.tmdbId == null && x.title === q.title))) ?? null;
  const eps = mine.filter((x) => x.kind === 'episode' && x.showTitle === q.title).sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
  return eps.find((x) => x.phase === 'on_device') ?? eps[0] ?? null;
}

/**
 * "Copy on mobile data" is offered (the owner, 2 December 2026): the item is ready on the Mac and not on the phone, the
 * phone is on mobile data now (never roaming), and the app can (1.9.3). Never for an item not yet ready.
 */
export function mobileOffer(it: FlightItem, status: PhoneStatus | null, b: FlightBridge | null): boolean {
  return it.phase === 'prepared' && status?.net === 'cellular' && !!b && typeof b.offlineCopyOnMobile === 'function';
}

/** The items the owner allowed on mobile data, as the app keeps them (none for an older app). */
export function mobileAllowed(b: FlightBridge | null): Set<string> {
  if (!b || typeof b.offlineMobileAllowed !== 'function') return new Set();
  try {
    const v = JSON.parse(b.offlineMobileAllowed()) as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Subtitles that came after the copy reached the phone, within two days: "New subtitles" on the row. */
export const NEW_SUBS_MS = 2 * 86_400_000;
export function newSubtitles(it: FlightItem, now: number): ('he' | 'en')[] {
  if (!it.onDeviceAt || !onPhone(it)) return [];
  // One the phone already took (at this version) is no longer coming: the line goes once the phone has them all.
  return it.subtitles.filter((s) => s.at != null && s.at > it.onDeviceAt! && now - s.at < NEW_SUBS_MS && it.subsGot?.[s.lang] !== (s.version ?? '')).map((s) => s.lang);
}

/**
 * The row's lines for subtitles still coming from the reading of the film's picture subtitles (docs 11.28 F16): being
 * read (English, then Hebrew translated from it, or the Hebrew pictures themselves), being translated, or what failed.
 * One line per state, Hebrew first.
 */
export function comingLines(it: Pick<FlightItem, 'subsComing'>): { key: string; tone: 'info' | 'warn' }[] {
  const c = it.subsComing ?? [];
  const has = (lang: 'he' | 'en', state: string) => c.find((x) => x.lang === lang && x.state === state);
  const out: { key: string; tone: 'info' | 'warn' }[] = [];
  // The film's Hebrew pictures themselves are read (it has no English ones to read and translate).
  if (has('he', 'reading')?.from === 'pictures') out.push({ key: 'flight.coming.readingHe', tone: 'info' });
  else if (has('he', 'reading')) out.push({ key: 'flight.coming.readingBoth', tone: 'info' });
  else if (has('en', 'reading')) out.push({ key: 'flight.coming.readingEn', tone: 'info' });
  if (has('he', 'translating')) out.push({ key: 'flight.coming.translating', tone: 'info' });
  const heFail = has('he', 'failed');
  const enFail = has('en', 'failed');
  if (enFail || heFail?.from === 'pictures') out.push({ key: 'flight.coming.failed', tone: 'warn' });
  else if (heFail) out.push({ key: heFail.why === 'no_key' ? 'flight.coming.noKey' : 'flight.coming.translationFailed', tone: 'warn' });
  return out;
}
