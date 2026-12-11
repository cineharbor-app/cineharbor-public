/**
 * The one watch button and its sheet "Where to watch?" (components/WatchButton.tsx): its label, the order of the
 * places, and the place used last. Plain rules, no React, so core/test/watchsheet.test.ts runs them.
 */

/** 41:15, 1:02:03: where Plex says the title was stopped. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The button's words: playing now on a TV (the remote instead), going on from a position, or plain "Watch". */
export function watchLabel(o: { playingOn?: string | null; offsetMs?: number | null }): { key: 'watch.playingOn' | 'watch.continueFrom' | 'watch.watch'; vars?: Record<string, string> } {
  if (o.playingOn) return { key: 'watch.playingOn', vars: { tv: o.playingOn } };
  if (o.offsetMs) return { key: 'watch.continueFrom', vars: { at: clock(o.offsetMs) } };
  return { key: 'watch.watch' };
}

/**
 * A place in the sheet: Plex on this device, Infuse (Apple devices), a TV (`tv:<id>`), an Apple TV through Plex
 * (`atv:<id>`), or an Apple TV directly by AirPlay (`air:<id>`).
 */
export type Place = 'plex' | 'infuse' | `tv:${string}` | `atv:${string}` | `air:${string}` | `cast:${string}`;

/**
 * The sheet's order, fixed: Plex on this device first (and Infuse beside it), then each TV, each Apple TV, as given.
 * The place used last is only marked ("· last"), never moved up (26 November 2026: a TV used last sat where "Plex on
 * this phone" usually is, and a play went to another room's TV).
 */
export function orderPlaces(places: Place[]): Place[] {
  return places.includes('plex') ? ['plex', ...places.filter((p) => p !== 'plex')] : places;
}

/** How far the Mac's clock is ahead of this device's (ms), from the Date of Core's answers; 0 when they agree. */
let skew = 0;
export const coreSkew = () => skew;
/** Learns the Mac's clock from an answer's Date (whole seconds: a gap under 30 s is that rounding, and left alone). */
export function noteCoreClock(date: string | null | undefined, now = Date.now()) {
  const at = date ? Date.parse(date) : NaN;
  if (!Number.isFinite(at)) return;
  skew = Math.abs(at - now) > 30_000 ? at - now : 0;
}

/** Who asked for a play: the page, the row of the sheet, whether it was the place used last, and when the sheet opened. */
export type TapFrom = { from: string; row?: number; last?: boolean; openedAt?: number };
/**
 * The order a play request carries (Core: tv/playorders.ts): a fresh id for this one tap (a copy of the request is
 * then played once), its time by the Mac's clock (one over a minute old is refused), and who asked.
 */
export function tapOrder(o: TapFrom, now = Date.now()) {
  const rnd = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${now.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return {
    tap: rnd,
    at: now + skew,
    from: o.from,
    ...(o.row != null ? { row: o.row } : {}),
    ...(o.last != null ? { last: o.last } : {}),
    ...(o.openedAt != null ? { sinceOpenMs: Math.max(0, now - o.openedAt) } : {}),
  };
}

/** How an Undo ended (Core: tv/undo.ts), as the words the bar says, one sentence each. */
export type UndoEnd = { stopped: string; off: string; plex: string };
export function undoEndKeys(e: UndoEnd): string[] {
  if (e.stopped === 'newer_play') return ['undo.end.newerPlay'];
  const out = [e.stopped === 'yes' ? 'undo.end.stopped' : e.stopped === 'nothing_playing' ? 'undo.end.nothing' : 'undo.end.notStopped'];
  if (e.off === 'yes') out.push('undo.end.off');
  else if (e.off === 'no') out.push('undo.end.offFailed');
  else if (e.off === 'cannot') out.push('undo.end.offCannot');
  if (e.plex === 'not_put_back' || e.plex === 'not_known') out.push('undo.end.plexNotBack');
  return out;
}

const LAST = 'cineharbor.watchPlace';
/** The place used last, per browser (a convenience: null when storage is blocked or empty). */
export function lastPlace(): string | null {
  try {
    return localStorage.getItem(LAST);
  } catch {
    return null;
  }
}
export function rememberPlace(p: Place) {
  try {
    localStorage.setItem(LAST, p);
  } catch {
    // Private window or storage blocked: the sheet keeps its plain order.
  }
}

/**
 * The words of an AirPlay or Cast play's end: a device that never asked the Mac for its film is said by what the
 * Mac's firewall told (keeping CineHarbor out, letting it in, off; not read: "perhaps the firewall").
 */
export function endKey(end: string, why?: string): string {
  // A copied picture the device did not play (Google Cast): its next film goes with Plex's picture, so: try again.
  if (why === 'copy_refused') return 'copy_refused';
  if (!/_never_asked$/.test(end)) return end;
  const tail = why === 'firewall_blocks' ? '_blocks' : why === 'firewall_allows' ? '_allows' : why === 'firewall_off' ? '_off' : why === 'way_skipped' ? '_skipped' : '';
  return `${end}${tail}`;
}
