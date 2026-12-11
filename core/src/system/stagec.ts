/**
 * Stage (c) of the disk placement (docs 6.25; the plan's R3, C1): the other hard disks take downloads, one at a time.
 * Here only what is pure: the stored record, the gate a disk must pass before the next one is turned on, and the words
 * of State now. The steps themselves (each behind the wait for no viewing) are in `placementstage.ts`.
 *
 * Each disk goes the way stage (a) and (b) built for the first one: downloads on with both clients parked → one restart
 * of the download program with its mount (the engines' start, the download program alone) → the disk seen from inside
 * → its own link probe → both its clients open (no canary: the first disk's canary proved the routing, which is the
 * same for every disk) → it joins placement by the most room.
 */
import { DAY_MS, STAGE_CLOCK } from './stageclock.ts';

export const STAGE_C_KEY = 'placement.stageC';
export const STAGE_C_WAIT = 'placement:stage-c';
export const STAGE_C_STEP = 'placement-stage-c';

export type StageCPhase = 'waiting for no viewing' | 'applying' | 'inside check' | 'link probe' | 'opening' | 'done' | 'failed';
/** One disk's way in. `asked`: when its turn was saved (the order); `joinedAt`: when both its clients read back open. */
export type StageCDisk = { phase: StageCPhase; since: number; asked: number; why?: string; joinedAt?: number; fs?: string };
/** Per disk slug. */
export type StageCRecord = Record<string, StageCDisk>;

/** The disk in the middle of its way in (at most one), or null. */
export function stageCCurrent(r: StageCRecord | null): string | null {
  return Object.entries(r ?? {}).find(([, x]) => x.phase !== 'done' && x.phase !== 'failed')?.[0] ?? null;
}

/** The disks that joined, in the order they joined. */
export function stageCJoined(r: StageCRecord | null): string[] {
  return Object.entries(r ?? {})
    .filter(([, x]) => x.phase === 'done')
    .sort((a, b) => (a[1].joinedAt ?? 0) - (b[1].joinedAt ?? 0))
    .map(([s]) => s);
}

export type GateRows = {
  /** Stage (b)'s choices (`placement.log`); a re-pointed wanted title is no new title homed there. */
  log: { at: number; disk: string | null; origin?: string }[];
  /** Imports read as linked or copied (notify/importlinks.ts). */
  imports: { lib_disk: string | null; result: string; cause?: string | null; at: number }[];
};

export type Gate = { slug: string; kind: 'first' | 'joined'; missing: string[]; homed: number; linked: number; firstLinkedAt: number | null };

/**
 * The gate one disk must pass before the next hard disk is turned on.
 * - `first` (the disk of stage (b), from when stage (b) turned on): `stageBTitles` new titles homed on it (the one-time
 *   re-point of wanted titles does not count: it homes hundreds at once and proves nothing) and as many imports
 *   linked, and `stageBCleanDays` clean days. Its play starts are not part of it (they are said beside it).
 * - `joined` (a disk of stage (c), from when it joined): `stageCDaysApart` clean days from its first linked import, or,
 *   while none landed yet, from when it joined.
 * Both: an import onto it copied with no known cause holds it. A clean day is one with no `!!` on the stage's lines
 * (`lastBroken`). Pure.
 */
export function diskGate(o: { slug: string; kind: 'first' | 'joined'; anchor: number; lastBroken: number | null; now: number; rows: GateRows }): Gate {
  const homed = o.rows.log.filter((e) => e.disk === o.slug && e.at >= o.anchor && e.origin !== 're-point').length;
  const mine = o.rows.imports.filter((r) => r.lib_disk === o.slug && r.at >= o.anchor);
  const linkedAt = mine.filter((r) => r.result === 'linked').map((r) => r.at);
  const linked = linkedAt.length;
  const firstLinkedAt = linked ? Math.min(...linkedAt) : null;
  const unnamed = mine.filter((r) => r.result === 'copied' && r.cause === 'unnamed').length;
  const missing: string[] = [];
  const days = (from: number) => Math.max(0, (o.now - Math.max(from, o.lastBroken ?? 0)) / DAY_MS);
  if (o.kind === 'first') {
    if (homed < STAGE_CLOCK.stageBTitles) missing.push(`titles homed ${homed} of ${STAGE_CLOCK.stageBTitles}`);
    if (linked < STAGE_CLOCK.stageBTitles) missing.push(`imports linked ${linked} of ${STAGE_CLOCK.stageBTitles}`);
    const d = days(o.anchor);
    if (d < STAGE_CLOCK.stageBCleanDays) missing.push(`clean ${d.toFixed(1)} of ${STAGE_CLOCK.stageBCleanDays} day${STAGE_CLOCK.stageBCleanDays === 1 ? '' : 's'}`);
  } else {
    const d = days(firstLinkedAt ?? o.anchor);
    const from = firstLinkedAt != null ? 'since its first linked import' : 'since it joined (no import on it yet)';
    if (d < STAGE_CLOCK.stageCDaysApart) missing.push(`clean ${d.toFixed(1)} of ${STAGE_CLOCK.stageCDaysApart} day${STAGE_CLOCK.stageCDaysApart === 1 ? '' : 's'} ${from}`);
  }
  if (unnamed) missing.push(`${unnamed} import${unnamed === 1 ? '' : 's'} onto it copied with no known cause`);
  return { slug: o.slug, kind: o.kind, missing, homed, linked, firstLinkedAt };
}

/**
 * The gate that holds the next hard disk now: the last disk that joined in stage (c), else the disk of stage (b).
 * Null: stage (b) is not done.
 */
export function nextGate(o: { stageB: { slug: string; phase: string; since: number } | null; stageC: StageCRecord | null; lastBroken: number | null; now: number; rows: GateRows }): Gate | null {
  if (o.stageB?.phase !== 'done') return null;
  const joined = stageCJoined(o.stageC);
  const last = joined[joined.length - 1];
  if (last) return diskGate({ slug: last, kind: 'joined', anchor: o.stageC![last].joinedAt ?? o.stageC![last].since, lastBroken: o.lastBroken, now: o.now, rows: o.rows });
  return diskGate({ slug: o.stageB.slug, kind: 'first', anchor: o.stageB.since, lastBroken: o.lastBroken, now: o.now, rows: o.rows });
}

/** One disk's place on its way in, for State now and the report. */
export function stageCDiskWords(x: StageCDisk, firstLinkedAt: number | null, linkPhase: string | null): string {
  const at = (t: number) => `${new Date(t).toISOString().slice(0, 16)}Z`;
  if (x.phase === 'done') return `joined ${at(x.joinedAt ?? x.since)}, link probe passed, ${firstLinkedAt != null ? `first import linked ${at(firstLinkedAt)}` : 'no import on it yet'}`;
  if (x.phase === 'failed') return `stopped: ${x.why ?? 'not said'}`;
  if (x.phase === 'inside check') return `set up ${at(x.since)}, waits to be seen from inside the download program`;
  if (x.phase === 'link probe') return `its link probe ${linkPhase ?? 'is asked'}`;
  if (x.phase === 'opening') return `link probe passed, its clients open (since ${at(x.since)})`;
  return `${x.phase} since ${at(x.since)}`;
}

/** What State now marks of stage (c): a disk whose way in stopped (the lead decides), a step left over for hours. */
export function stageCBroken(r: StageCRecord | null, label: (slug: string) => string, now: number): string[] {
  const out: string[] = [];
  for (const [slug, x] of Object.entries(r ?? {})) {
    if (x.phase === 'failed') out.push(`stage (c) stopped at ${label(slug)}: ${x.why ?? 'not said'} (no other disk is turned on; the lead decides)`);
    if ((x.phase === 'applying' || x.phase === 'opening') && now - x.since > 2 * 3_600_000) out.push(`stage (c): ${label(slug)}'s ${x.phase} has not ended for ${Math.round((now - x.since) / 3_600_000)} h`);
  }
  return out;
}
