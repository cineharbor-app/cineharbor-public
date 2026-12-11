/**
 * Viewing mode on the screens: while somebody watches through Plex, downloads and seeding are slowed and heavy
 * jobs wait for the end of the viewing. Core decides all of it; this file only decides, in one place, what the
 * screens say about Core's answer, so Home's line, the Settings card and the waiting lines never disagree.
 * Plain functions with no page (tested in tools/shots/viewing.test.mjs). Only types come from api.ts.
 */
import type { Kind, ViewingBlock, ViewingDone, ViewingJob, ViewingStatus, ViewingWaiting } from './api.ts';

/** The speeds the owner can pick (bytes/s, multiples of 1024; 0 = don't slow). The same lists as Core's settings. */
export const VIEWING_UP = [0, 256000, 512000, 1048576, 2097152];
export const VIEWING_DOWN = [0, 1048576, 2097152, 5242880, 10485760];

const MIN = 60_000;
const JOBS: readonly ViewingJob[] = ['organize', 'move', 'cleanup'];
const STATES: readonly ViewingStatus['state'][] = ['off', 'nobody', 'watching', 'unknown', 'restoring'];
const BLOCKS: readonly ViewingBlock[] = ['viewing', 'stop_everything', 'switch', 'disconnected', 'move'];
const OUTCOMES: readonly ViewingDone['outcome'][] = ['starting', 'started', 'failed', 'expired', 'cancelled', 'interrupted'];

const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const str = (x: unknown) => (typeof x === 'string' ? x : null);
const oneOf = <T extends string>(list: readonly T[], x: unknown): T | null => (list.includes(x as T) ? (x as T) : null);

/**
 * GET /api/viewing as the page can use it. A page cached before (or after) a change in Core must not break on
 * an answer it does not expect: a field it does not know, or a value it cannot use, is read as absent.
 * Not an object at all (an old Core's "not found", a tunnel's own page): null, nothing to show.
 */
export function readViewingAnswer(raw: unknown): ViewingStatus | null {
  const r = obj(raw);
  if (!r) return null;
  const waiting: ViewingWaiting[] = [];
  for (const x of Array.isArray(r.waiting) ? r.waiting : []) {
    const w = obj(x);
    const id = str(w?.id);
    const job = oneOf(JOBS, w?.job);
    if (!w || !id || !job) continue;
    const kind = oneOf<Kind>(['movie', 'tv'], w.kind);
    const ids = Array.isArray(w.ids) && w.ids.every((i) => typeof i === 'number') ? (w.ids as number[]) : null;
    // A cleanup's titles: one the page cannot read (a kind it does not know, an id that is not a number) is left out.
    const items = Array.isArray(w.items)
      ? w.items.flatMap((x) => {
          const i = obj(x);
          const k = oneOf<Kind>(['movie', 'tv'], i?.kind);
          return k && num(i?.id) != null ? [{ kind: k, id: num(i?.id)! }] : [];
        })
      : null;
    waiting.push({
      id,
      job,
      at: str(w.at) ?? '',
      ...(kind && { kind }),
      ...(num(w.n) != null && { n: num(w.n)! }),
      ...(str(w.to) && { to: str(w.to)! }),
      ...(ids && { ids }),
      ...(items && { items }),
      // Only the two values Core sends there: a cleanup that waits for a move between disks, a move that waits
      // for a cleanup from the list.
      ...((w.waitsFor === 'move' || w.waitsFor === 'cleanup') && { waitsFor: w.waitsFor }),
    });
  }
  const done: ViewingDone[] = [];
  for (const x of Array.isArray(r.done) ? r.done : []) {
    const d = obj(x);
    const id = str(d?.id);
    const job = oneOf(JOBS, d?.job);
    const outcome = oneOf(OUTCOMES, d?.outcome);
    if (!d || !id || !job || !outcome) continue;
    const s = obj(d.summary);
    const summary = s && num(s.ok) != null && num(s.failed) != null ? { ok: num(s.ok)!, failed: num(s.failed)! } : null;
    const errors = Array.isArray(d.errors) ? d.errors.filter((e): e is string => typeof e === 'string').slice(0, 5) : [];
    done.push({ id, job, at: str(d.at) ?? '', outcome, ...(str(d.error) && { error: str(d.error)! }), ...(summary && { summary }), ...(errors.length && { errors }) });
  }
  return {
    // On unless Core says plainly that it is off (it is on by default).
    enabled: r.enabled !== false,
    up: num(r.up),
    down: num(r.down),
    // A state this page does not know says nothing it can show: as if nobody watched.
    state: oneOf(STATES, r.state) ?? 'nobody',
    since: str(r.since),
    seenAt: str(r.seenAt),
    slowed: r.slowed === true,
    upInForce: num(r.upInForce),
    downInForce: num(r.downInForce),
    restoring: r.restoring === true,
    // Absent (an older Core, or a reason this page does not know): the waiting lines speak as they did before.
    ...(r.waitingFor === null ? { waitingFor: null } : oneOf(BLOCKS, r.waitingFor) ? { waitingFor: oneOf(BLOCKS, r.waitingFor) } : {}),
    waiting,
    done,
  };
}

/**
 * The waiting entries in a job's answer: `{ waiting: { id } }` (Organize, a move, cleanup) or
 * `{ jobs, waiting: [{ id }] }` (moving everything from a disk). An answer of an older Core has none.
 */
export function waitingIdsOf(body: unknown): string[] {
  const w = obj(body)?.waiting;
  const list = Array.isArray(w) ? w : w ? [w] : [];
  return list.map((x) => str(obj(x)?.id)).filter((x): x is string => !!x);
}

/** Ten minutes after the last sighting, slowed speeds that are still there are worth a word (Core tries every 30 s). */
const STILL_SLOW_AFTER = 10 * MIN;
const longAgo = (iso: string | null, now: number, ms: number) => iso == null || !(now - Date.parse(iso) < ms);

/**
 * A last result that needs the owner (amber): a job that did not start (failed, too old, cut by a restart), or a
 * move to the Trash that left some of its titles in place.
 */
export const doneBad = (d: ViewingDone) =>
  ['failed', 'expired', 'interrupted'].includes(d.outcome) || (d.outcome === 'started' && d.job === 'cleanup' && (d.summary?.failed ?? 0) > 0);

/** Such a result, said on Home for a day at most. */
export const didNotStart = (d: ViewingDone, now: number) => doneBad(d) && !longAgo(d.at, now, 24 * 60 * MIN);

/**
 * The time (Core's clock) of the newest last result the card shows in an answer: the Settings card keeps it as
 * "seen", and Home no longer speaks of a result at or before it. Core's own times, not the phone's clock: a
 * phone a few minutes ahead would otherwise hide a failure that came after the card was opened. A job still
 * "starting" is not shown, and may turn "interrupted" later with that same time: it is left out.
 */
export function lastDoneAt(v: ViewingStatus): number | null {
  const times = v.done.filter((d) => doneKey(d) !== null).map((d) => Date.parse(d.at)).filter((n) => Number.isFinite(n));
  return times.length ? Math.max(...times) : null;
}

/**
 * Whether an answer shown on the Settings card marks its results seen (Home's amber line then goes). The first
 * answer after the card opens does: the owner opened Settings after the failure. A later one (a poll while the
 * page stays open) only while the page is in front of the owner (`visible`) and the card's own box is on the
 * screen (`inView`; null where the browser cannot tell, which counts as on the screen).
 */
export const shouldMarkSeen = (o: { first: boolean; visible: boolean; inView: boolean | null }) => o.first || (o.visible && o.inView !== false);

/**
 * Why a job on the waiting list has not started yet, as the screens say it ('soon': nothing is in the way).
 * `'cleanup'` is only ever one row's reason (a move held behind a cleanup from the list), never the list's.
 */
export type WaitReason = ViewingBlock | 'soon' | 'cleanup';

/**
 * Why the jobs on the list wait, as Core says it (`waitingFor`): it names Stop everything, the switch and a
 * disconnect before the viewing, and nothing once the viewing no longer holds jobs (after six hours of it), so
 * "somebody watches" alone is not a reason here. No answer, or one without `waitingFor` (a Core older than
 * it): the viewing, as before. Null: nothing is in the way, the next job starts within minutes.
 */
export function waitReason(v: ViewingStatus | null): WaitReason {
  if (!v || v.waitingFor === undefined) return 'viewing';
  return v.waitingFor ?? 'soon';
}

/**
 * Why one line waits: a line that waits for another job says that job whatever holds the list (Core refuses
 * "anyway" for it with that name) — a cleanup held behind a move between disks, which can take hours, or a move
 * held behind a cleanup from the list; every other line, the list's reason.
 */
export const rowReason = (reason: WaitReason, line: Pick<ViewingWaiting, 'waitsFor'>): WaitReason => line.waitsFor ?? reason;

/**
 * "Start now anyway" overrides the viewing, and nothing else: held by Stop everything, the disk switch, a
 * disconnect, a move between disks or a cleanup from the list, the job would be refused, so only "Don't start
 * it" is offered.
 */
export const canStartAnyway = (r: WaitReason) => r === 'viewing' || r === 'soon';

/** "Someone is watching now … start anyway?" is asked only while that is true. */
export const asksBeforeAnyway = (r: WaitReason) => r === 'viewing';

/** The words under a waiting job: the page's own (`own`) while somebody watches, the shared ones after. */
export const waitingKey = (r: WaitReason, own: string) => (r === 'viewing' ? own : `viewing.waitAfter.${r}`);

/** The title over the Settings card's list of waiting jobs. */
export const waitingTitleKey = (r: WaitReason) => (r === 'viewing' ? 'viewing.waitingTitle' : `viewing.waitingTitleAfter.${r}`);

/**
 * The waiting entries a page shows: those of its own job in Core's list, and the ids its own tap was answered
 * with. Those are shown also while missing from the list, until an answer fetched after the tap has come
 * (`pending`): the list on the page may be older than the tap, and the next look at it may be cut.
 */
export function shownWaiting(list: ViewingWaiting[] | null, match: (w: ViewingWaiting) => boolean, known: string[], pending: boolean): ViewingWaiting[] {
  // Only the id is needed to start or cancel it; the page's own words say what it is.
  const placeholder = (id: string): ViewingWaiting => ({ id, job: 'organize', at: '' });
  if (!list) return known.map(placeholder);
  const mine = list.filter((w) => match(w) || known.includes(w.id));
  return pending ? [...mine, ...known.filter((id) => !list.some((w) => w.id === id)).map(placeholder)] : mine;
}

/** The titles (`kind:id`) a waiting cleanup will move to the Trash: the Disk space card shows them as waiting. */
export function waitingTitles(waiting: ViewingWaiting[]): Set<string> {
  return new Set(waiting.filter((w) => w.job === 'cleanup').flatMap((w) => (w.items ?? []).map((i) => `${i.kind}:${i.id}`)));
}

export type HomeLine = { first: string | null; waiting: { key: string; n: number } | null; failed: boolean; amber: boolean };

/**
 * Home's line, or null when there is nothing to say. Hidden while Stop everything is not idle: its own line
 * speaks then, and Plex is stopped by it anyway. `seen`: the newest last result the Settings card has shown.
 */
export function homeLine(v: ViewingStatus | null, o: { downloadsPaused: boolean; quietIdle: boolean; now: number; seen?: number | null }): HomeLine | null {
  if (!v || !o.quietIdle) return null;
  const on = v.state === 'watching' || v.state === 'unknown';
  let first: string | null = null;
  if (on) {
    // Downloads paused by the owner, or set to "don't slow": only seeding is slowed.
    if (v.slowed) first = o.downloadsPaused || v.downInForce === 0 ? 'viewing.home.seedingSlowed' : 'viewing.home.slowed';
    // "Heavy jobs wait until the viewing ends" only while the viewing really holds them (or an older Core does
    // not say): after six hours of one viewing Core holds nothing, and that line would not be true.
    else if (v.waitingFor === 'viewing' || v.waitingFor === undefined) first = 'viewing.home.on';
  } else if (v.restoring && longAgo(v.seenAt, o.now, STILL_SLOW_AFTER)) {
    // From the flag, not the state: switched off in Settings, the state is 'off' while the speeds are put back,
    // and then "the viewing has ended" is not known (only the switch changed).
    first = v.enabled ? 'viewing.home.stillSlow' : 'viewing.home.stillSlowOff';
  }
  const n = v.waiting.length;
  // "When the viewing is over" only when the viewing is what holds some line: lines that each wait for another
  // job (hours, perhaps) are "waiting and start by themselves", also while somebody watches.
  const after = waitReason(v) !== 'viewing' || v.waiting.every((w) => w.waitsFor) ? 'After' : '';
  const waiting = n ? { key: `viewing.home.waiting${n === 1 ? 'One' : 'Many'}${after}`, n } : null;
  // Until the owner has opened the Settings card after it (`seen`, see lastDoneAt), and for a day at most.
  const failed = v.done.some((d) => didNotStart(d, o.now) && !(o.seen != null && Date.parse(d.at) <= o.seen));
  if (!first && !waiting && !failed) return null;
  return { first, waiting, failed, amber: failed || first === 'viewing.home.stillSlow' || first === 'viewing.home.stillSlowOff' };
}

/**
 * A download row that reads as "no sources" only because everything is slowed: it has sources, so it is
 * slow, not dead (and the owner should not cancel a healthy the private site download over it).
 */
export function rowSlowOnly(v: ViewingStatus | null, stalled: boolean, seeds: number | null): boolean {
  return !!v?.slowed && stalled && (seeds ?? 0) > 0;
}

export type StatusLine =
  | { key: 'viewing.statusOff' | 'viewing.statusNobody' | 'viewing.statusUnknown' }
  | { key: 'viewing.statusStillSlow' | 'viewing.statusStillSlowOff'; amber: true }
  | { key: 'viewing.statusWatching'; since: string | null }
  | { key: 'viewing.statusSlowed'; up: number; down: number }
  | { key: 'viewing.statusSlowedUp'; up: number }
  | { key: 'viewing.statusSlowedDown'; down: number };

/**
 * What the Settings card says the mode is doing now: one line, and the speeds in force while slowed.
 * `v.enabled` is the switch as the card shows it (right after a tap, the tapped value): switched off, the line
 * is "Off" whatever else Core still says, and slowed speeds still being put back are said from the flag.
 */
export function statusLines(v: ViewingStatus, now: number): StatusLine[] {
  const late = v.restoring && longAgo(v.seenAt, now, STILL_SLOW_AFTER);
  if (!v.enabled) return late ? [{ key: 'viewing.statusOff' }, { key: 'viewing.statusStillSlowOff', amber: true }] : [{ key: 'viewing.statusOff' }];
  if (v.state === 'restoring') return late ? [{ key: 'viewing.statusStillSlow', amber: true }] : [{ key: 'viewing.statusNobody' }];
  // 'off' with the switch on: just switched on, Core has not looked at Plex yet.
  if (v.state === 'nobody' || v.state === 'off') return [{ key: 'viewing.statusNobody' }];
  const out: StatusLine[] = [v.state === 'unknown' ? { key: 'viewing.statusUnknown' } : { key: 'viewing.statusWatching', since: v.since }];
  const up = v.upInForce ?? 0;
  const down = v.downInForce ?? 0;
  // 0 is "no limit" in that direction: only the other one is said.
  if (v.slowed && up > 0 && down > 0) out.push({ key: 'viewing.statusSlowed', up, down });
  else if (v.slowed && up > 0) out.push({ key: 'viewing.statusSlowedUp', up });
  else if (v.slowed && down > 0) out.push({ key: 'viewing.statusSlowedDown', down });
  return out;
}

/**
 * "While the library is copied, seeding is limited to … anyway": only while a copy runs (its cap is the only
 * one CineHarbor sets) and the seeding in force is below what the owner chose.
 */
export function copyCapShown(v: ViewingStatus, copying: boolean): boolean {
  const inForce = v.upInForce ?? 0;
  return copying && inForce > 0 && (v.up === 0 || (v.up != null && inForce < v.up));
}

/** The sentence for one last result; null for one still starting (Core turns it into "interrupted" after 10 minutes). */
export function doneKey(d: ViewingDone): string | null {
  if (d.outcome === 'started') return d.job === 'cleanup' && d.summary ? 'viewing.done.cleanup' : 'viewing.done.started';
  if (d.outcome === 'failed') return d.job === 'organize' && d.error === 'changed' ? 'viewing.done.changed' : 'viewing.done.failed';
  if (d.outcome === 'starting') return null;
  return `viewing.done.${d.outcome}`;
}
