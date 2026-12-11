import fs from 'node:fs';
import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import { startedAll, type QbitClient } from './qbittorrent.ts';
import { fromSite } from '../sites/index.ts';
import { seedStartHeld } from './seedhold.ts';
import { readLimit } from './stucklimit.ts';
import { diskOfContainerPath, diskThereOnMac } from '../notify/imports.ts';
import { SEEN_KEY, seenSinceStart, type SeenRecord } from '../stack/diskseen.ts';
import { volumeMounted } from '../system/disks.ts';

/*
 * A site or pack torrent mended (docs 2.8a). A torrent of a private site, or one of Core's own categories (a pack),
 * that the download program left in `error` or `missingFiles` (an unclean restart of the Mac: "file too short"), or
 * that reads whole but sits among the downloads, uploads nothing: for the site that is seeding not done. Nobody else
 * mends it: the cleaner's repair starts it once and then only replaces what has a queue record.
 *
 * What is done is only ever: ask the download program to check the files again, then start the torrent. Never a stop,
 * never a delete. Never while its disk is not there (a check against the empty folder in a disk's place would find
 * nothing, and the start after it would download everything again), and never while another machine holds the torrents.
 */

const MIN = 60_000;
const H = 60 * MIN;
export const MEND_KEY = 'downloads.mend';
export const MEND = {
  /** How long a torrent is seen broken before anything is asked: a disk that dropped a moment ago reads the same. */
  waitMs: 5 * MIN,
  /** The check's first state may lag the request; after this long with no check seen, it is taken as over. */
  settleMs: 2 * MIN,
  /** A check that has not ended by then counts as a failed try (hundreds of GB on a slow disk take an hour or two). */
  checkLimitMs: 6 * H,
  /** Running this long after the start: mended, the record is closed. */
  provenMs: 10 * MIN,
  /** Tries with a growing wait between them; after them, one try a day. */
  tries: 3,
  backoffMs: [30 * MIN, 2 * H, 6 * H],
  laterMs: 24 * H,
  /** State now marks a torrent in error this long. */
  alertMs: H,
  /** A record nothing has confirmed for this long says nothing about now. */
  freshMs: 15 * MIN,
};

export type MendRow = { hash: string; name: string; state: string; progress: number; category?: string | null; tracker?: string | null; save_path?: string };
export interface MendRecord {
  hash: string;
  name: string;
  why: 'error' | 'missingFiles' | 'whole-not-seeding';
  /** When it was first seen broken, and when a round last saw it so. */
  since: number;
  seenAt: number;
  /**
   * `seen` (noted, waiting its few minutes or its turn) · `recheck` (the intent, saved before the check is asked) ·
   * `checking` (asked) · `started` (started after the check, watched) · `waiting` (a try failed, until `next`) ·
   * `short` (the check found far less than there was: not started, the owner is told).
   */
  phase: 'seen' | 'recheck' | 'checking' | 'started' | 'waiting' | 'short';
  /** When the phase began. */
  at: number;
  tries: number;
  /** How much of it there was before the check (0 to 1). */
  before?: number;
  sawChecking?: boolean;
  next?: number;
}
type Records = Record<string, MendRecord>;
type Store = { get<T>(key: string): T | null; set(key: string, value: unknown): void };

const BROKEN = /^(error|missingFiles)$/;
/** Running among the downloads (a stopped one is somebody's stop, not ours to undo). */
const DOWNLOADING = /^(stalledDL|downloading|forcedDL|queuedDL)$/;
const CHECKING = /^(checkingDL|checkingUP|checkingResumeData|moving|allocating)$/;

const brokenWhy = (t: MendRow): MendRecord['why'] | null =>
  BROKEN.test(t.state) ? (t.state as 'error' | 'missingFiles') : DOWNLOADING.test(t.state) && Number(t.progress) >= 1 ? 'whole-not-seeding' : null;

const read = (state: Pick<Store, 'get'>): Records => state.get<Records>(MEND_KEY) ?? {};

/**
 * Why nothing may be rechecked or started now, or null. Everything that stops the torrents or the engines on purpose,
 * or works on the disks: the engines held, Stop everything (from its wait on), a library switch, a disk taken away,
 * downloads paused (the owner's, the library copy's), a disk erase, items moving between disks, a disk rename.
 */
export function mendHeld(state: Pick<Store, 'get'>, holds: string[]): string | null {
  if (holds.length) return 'the engines are held';
  const guard = seedStartHeld(state);
  if (guard) return guard;
  if ((state.get<{ phase?: string }>('quiet.all')?.phase ?? 'idle') !== 'idle') return 'stop_everything';
  if (state.get<{ at?: string }>('downloads.paused')?.at) return 'downloads paused';
  if (['checking', 'erasing', 'looking'].includes(state.get<{ phase?: string }>('disks.erase')?.phase ?? '')) return 'a disk is being erased';
  if ((state.get<{ finishedAt?: number }[]>('disks.moves') ?? []).some((m) => !m.finishedAt)) return 'items are moving between disks';
  const rename = state.get<{ phase?: string; torrentsChecked?: boolean }>('disks.rename');
  if (rename && (rename.torrentsChecked === false || !['idle', 'done', 'undone'].includes(rename.phase ?? 'idle'))) return 'a disk is being renamed';
  return null;
}

/** Why this one torrent may not be touched now, or null: its own disk, and whoever keeps it stopped. */
function ownHold(t: MendRow, state: Pick<Store, 'get'>, root: string | null | undefined): string | null {
  const h = t.hash.toLowerCase();
  if ((state.get<{ held?: string[] }>('downloads.newOnly')?.held ?? []).some((x) => x.toLowerCase() === h)) return 'kept stopped by "new only"';
  if (readLimit(state).held[h]) return 'kept by the stuck limit';
  // The name fix's own stops (stalled.ts `NAMES_STOPPED`): it starts them again itself.
  if ((state.get<{ hash: string }[]>('stalled.namesStopped') ?? []).some((r) => r.hash?.toLowerCase() === h)) return 'stopped by the name fix';
  if (!root || !fs.existsSync(root) || !volumeMounted(root)) return 'the library disk is not there';
  const disk = diskOfContainerPath(t.save_path);
  if (!disk) return 'its disk is not known';
  if (!diskThereOnMac(disk, root)) return 'its disk is not there';
  if (!seenSinceStart(state.get<SeenRecord>(SEEN_KEY), disk)) return 'its disk is not seen from inside the download program';
  return null;
}

/** The cleaner's repair (2.8) leaves a torrent alone while the mending still tries it, or has found it short. */
export function mendOwns(state: Pick<Store, 'get'>, hash: string): boolean {
  const r = read(state)[hash.toLowerCase()];
  return !!r && (r.phase === 'short' || r.tries < MEND.tries);
}

export interface MendDeps {
  q: Pick<QbitClient, 'trackers' | 'recheck' | 'startTorrents'> & { torrents(): Promise<unknown> };
  state: Store;
  holds: () => string[];
  libraryRoot: () => string | null | undefined;
  now?: () => number;
  log: (m: string) => void;
}

/** One round: note what is broken, close what is fine again, and carry the one torrent whose turn it is one step on. */
export async function mendRound(d: MendDeps): Promise<void> {
  const now = d.now ?? Date.now;
  const list = (await d.q.torrents().then((l) => l, () => null)) as MendRow[] | null;
  // No answer, or an empty one (the program still loading): told nothing. Nothing is asked, noted or forgotten.
  if (!Array.isArray(list) || !list.length) return;
  const byHash = new Map(list.map((t) => [String(t.hash).toLowerCase(), t]));
  // Whose it is, asked before the records are read again: only a site torrent or one of Core's own categories.
  const ours = new Set<string>();
  const had = read(d.state);
  for (const t of list) {
    const h = t.hash.toLowerCase();
    if (had[h]) ours.add(h);
    else if (brokenWhy(t) && (String(t.category ?? '').startsWith('cineharbor-') || (await fromSite(d.q, t)) === true)) ours.add(h);
  }
  const recs = read(d.state);
  const save = () => d.state.set(MEND_KEY, recs);
  const t0 = now();
  for (const h of Object.keys(recs)) {
    const t = byHash.get(h);
    const r = recs[h];
    // Not in a list that answered: the torrent is gone, and so is its record.
    if (!t) {
      delete recs[h];
      continue;
    }
    const why = brokenWhy(t);
    if (why) {
      r.seenAt = t0;
      r.why = why;
      continue;
    }
    if (r.phase === 'recheck' || r.phase === 'checking') continue;
    // Found short and left stopped: the note stays (and State now's mark) until somebody starts or removes it.
    if (r.phase === 'short' && /^(stopped|paused)DL$/.test(t.state)) {
      r.seenAt = t0;
      continue;
    }
    if (r.phase === 'started' && t0 - r.at < MEND.provenMs) continue;
    if (r.phase === 'started') d.log(`Mending: running again after its check: ${r.name}`);
    delete recs[h];
  }
  for (const t of list) {
    const h = t.hash.toLowerCase();
    const why = brokenWhy(t);
    if (why && ours.has(h) && !recs[h]) recs[h] = { hash: h, name: t.name, why, since: t0, seenAt: t0, phase: 'seen', at: t0, tries: 0 };
  }
  // A try that failed: in error again (or still whole among the downloads) a while after its start.
  const fail = (r: MendRecord, what: string) => {
    r.tries += 1;
    r.phase = 'waiting';
    r.at = now();
    r.next = now() + (r.tries >= MEND.tries ? MEND.laterMs : MEND.backoffMs[r.tries - 1]);
    delete r.sawChecking;
    d.log(`Mending: ${what} (try ${r.tries}); the next try is ${r.tries >= MEND.tries ? 'in a day' : `in ${Math.round((r.next - r.at) / MIN)} minutes`}: ${r.name}`);
  };
  for (const r of Object.values(recs)) {
    const t = byHash.get(r.hash)!;
    if (r.phase === 'started' && brokenWhy(t) && t0 - r.at >= MEND.settleMs) fail(r, `${t.state === 'error' || t.state === 'missingFiles' ? 'in error again' : 'still not seeding'} after its check and start`);
  }
  save();
  const heldNow = () => mendHeld(d.state, d.holds());
  if (heldNow()) return;

  // One at a time: the one already on its way, or else the one waiting longest whose time has come.
  let cur = Object.values(recs).find((r) => r.phase === 'recheck' || r.phase === 'checking');
  if (!cur) {
    const due = Object.values(recs)
      .filter((r) => (r.phase === 'seen' && t0 - r.since >= MEND.waitMs) || (r.phase === 'waiting' && t0 >= (r.next ?? 0)))
      .filter((r) => !ownHold(byHash.get(r.hash)!, d.state, d.libraryRoot()))
      .sort((a, b) => a.since - b.since)[0];
    if (!due) return;
    // The intent first (rule 1): a restart from here on asks the check (again), never a start with no check.
    Object.assign(due, { phase: 'recheck', at: now(), before: Number(byHash.get(due.hash)!.progress) || 0 });
    delete due.sawChecking;
    save();
    cur = due;
  }
  const t = byHash.get(cur.hash)!;
  if (cur.phase === 'recheck') {
    const wait = ownHold(t, d.state, d.libraryRoot());
    if (wait) return;
    // Through the start gate, which reads the torrent's row and its disk right before (docs 6.25).
    const asked = await d.q.recheck([t.hash]).then(startedAll, () => null);
    if (asked === null) return; // no answer: the intent stays, the next round asks again
    if (!asked) {
      d.log(`Mending: the check is held for now (its disk); asked again at the next round: ${cur.name}`);
      return;
    }
    Object.assign(cur, { phase: 'checking', at: now() });
    save();
    d.log(`Mending: ${cur.why === 'whole-not-seeding' ? 'reads whole but is not seeding' : `left in ${cur.why}`} — asked the download program to check its files again: ${cur.name}`);
    return;
  }
  // `checking`: wait for the check to end, within its limit.
  if (CHECKING.test(t.state)) {
    if (!cur.sawChecking) {
      cur.sawChecking = true;
      save();
    }
    if (now() - cur.at > MEND.checkLimitMs) {
      fail(cur, 'its check did not end in six hours');
      save();
    }
    return;
  }
  if (!cur.sawChecking && now() - cur.at < MEND.settleMs) return;
  // Far less than there was: the files may not be where the program looks. Starting would download it all again.
  if ((cur.before ?? 0) >= 0.1 && Number(t.progress) < (cur.before ?? 0) * 0.5) {
    Object.assign(cur, { phase: 'short', at: now() });
    save();
    d.log(`Mending: the check found ${Math.round(Number(t.progress) * 100)}% where there was ${Math.round((cur.before ?? 0) * 100)}% — not started, left for the owner: ${cur.name}`);
    return;
  }
  // Asked again right before the start (rule 3): a hold or a disk may have changed during the check.
  if (heldNow() || ownHold(t, d.state, d.libraryRoot())) return;
  const started = await d.q.startTorrents([t.hash]).then(startedAll, () => null);
  if (!started) return; // held at the gate or no answer: the record stays `checking`, the next round starts it
  Object.assign(cur, { phase: 'started', at: now() });
  save();
  d.log(`Mending: its check is over (${Math.round(Number(t.progress) * 100)}%), started: ${cur.name}`);
}

/** State now's line and what should never be true: a site or pack torrent in error for over an hour while the engines run. */
export function mendState(get: <T>(key: string) => T | null, now: number, up: boolean): { state: string; detail?: string; broken: string[] } {
  const recs = Object.values(read({ get }));
  const fresh = recs.filter((r) => now - r.seenAt < MEND.freshMs);
  const broken: string[] = [];
  if (up) {
    const long = fresh.filter((r) => r.why !== 'whole-not-seeding' && r.phase !== 'short' && now - r.since > MEND.alertMs);
    if (long.length) broken.push(`${long.length} site or pack torrent(s) in error for over an hour (${long.map((r) => `${r.name.slice(0, 60)}: ${Math.round((now - r.since) / H)} h, ${r.tries} tries, ${r.phase}`).slice(0, 3).join('; ')})`);
    const short = fresh.filter((r) => r.phase === 'short');
    if (short.length) broken.push(`the check of ${short.length} site or pack torrent(s) found far less than there was, so it was not started (${short.map((r) => r.name.slice(0, 60)).slice(0, 3).join('; ')})`);
  }
  const n = (p: MendRecord['phase'][]) => recs.filter((r) => p.includes(r.phase)).length;
  const detail = [
    [n(['seen']), 'noted'],
    [n(['recheck', 'checking']), 'being checked'],
    [n(['started']), 'started, watched'],
    [n(['waiting']), 'waiting for the next try'],
    [n(['short']), 'not started (found short)'],
  ]
    .filter(([c]) => c)
    .map(([c, w]) => `${c} ${w}`)
    .join('; ');
  return { state: recs.length ? `${recs.length} followed` : 'none', detail: detail || undefined, broken };
}

/** The round, every minute, one at a time; only while the engines are ready. */
export function startMend(stack: StackManager, settings: SettingsStore, state: Store, log: (m: string) => void, intervalMs = MIN): () => void {
  let running = false;
  const run = async () => {
    if (running || !settings.get().setupComplete) return;
    running = true;
    try {
      if ((await stack.status()).phase !== 'ready') return;
      await mendRound({ q: stack.engines().qbit, state, holds: () => stack.holds(), libraryRoot: () => settings.get().libraryRoot, log });
    } finally {
      running = false;
    }
  };
  const id = setInterval(() => void run().catch(() => {}), intervalMs);
  const first = setTimeout(() => void run().catch(() => {}), 2 * MIN);
  return () => {
    clearInterval(id);
    clearTimeout(first);
  };
}
