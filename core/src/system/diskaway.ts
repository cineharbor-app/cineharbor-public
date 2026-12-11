import type { StackManager } from '../stack/manager.ts';
import type { SettingsStore } from '../settings.ts';
import type { StateStore } from '../discovery/candidates.ts';
import { escapeHtml } from '../notify/telegram.ts';

/**
 * A library disk that went away (unplugged, a cable, a forced eject): one Telegram message once it has been away for
 * three minutes (not for a blip), naming it, and one when it is back and the engines run again.
 *
 * The engines' manager stops them at once when a library disk is missing and tries every minute (`checkDisks`, the
 * start's `library_disk_missing`). On Nov 26 the owner pulled the main library disk for ten minutes and heard nothing:
 * the only alert was the engines' own, after a quarter of an hour, and it would not have named the disk.
 *
 * One owner: this alert alone writes `alerts.diskAway`. It reads the manager's memory (no engine, no disk, no wait), so a
 * run is one synchronous step: read, decide, save, send. The record is saved before the message goes out, in the same
 * step, so a restart of Core neither loses the count nor sends a message twice. Held engines (Stop everything, a disk
 * disconnected on purpose, a disk switch) are not "missing": the manager does not wait for a disk then.
 */

export const DISK_AWAY_KEY = 'alerts.diskAway';
/** How long a library disk is away before the message goes out. */
export const DISK_AWAY_AFTER_MS = 3 * 60_000;
const TICK_MS = 60_000;

export interface DiskAwayRecord {
  /** When this run of the alert first saw a library disk missing. */
  since: number;
  /** The disks' names (their folder under /Volumes), as the manager said them. */
  disks: string[];
  /** When the "away" message was sent (or would have been, with "Problems" off). */
  toldAt?: number;
}

/** What the alert reads of the manager. */
export interface DiskAwaySeen {
  /** The library disks the engines' start waits for because they are not connected (empty: none). */
  missing: string[];
  /** The engines run (phase `ready`). */
  ready: boolean;
  /** The names of the library disks now (the settings), so a disk taken out of the library gets no "back". */
  library: string[];
}

/** Pure: the next record and the message to send, if any. */
export function diskAwayStep(rec: DiskAwayRecord | null, seen: DiskAwaySeen, now: number): { next: DiskAwayRecord | null; send?: { kind: 'away' | 'back'; disks: string[] } } {
  if (seen.missing.length) {
    if (!rec) return { next: { since: now, disks: [...seen.missing] } };
    // Told already: that message stands (a second disk that goes meanwhile is under the same "downloads are stopped").
    if (rec.toldAt) return { next: rec };
    const next = { ...rec, disks: [...seen.missing] };
    if (now - rec.since >= DISK_AWAY_AFTER_MS) return { next: { ...next, toldAt: now }, send: { kind: 'away', disks: next.disks } };
    return { next };
  }
  if (!rec) return { next: null };
  // Back within three minutes: a blip, nothing to tell.
  if (!rec.toldAt) return { next: null };
  // Back, but the engines are not running yet (starting, or failing for another reason, which has its own alert):
  // "downloads are running again" is not true yet.
  if (!seen.ready) return { next: rec };
  const still = rec.disks.filter((n) => seen.library.includes(n));
  return still.length ? { next: null, send: { kind: 'back', disks: still } } : { next: null };
}

const iso = (n: string) => `⁨${escapeHtml(n)}⁩`;
const quoted = (disks: string[]) => disks.map((n) => `"${iso(n)}"`).join(', ');

/** The two messages, in Hebrew and English. A name in a Hebrew line is isolated left to right (or its quotes jump). */
export function diskAwayText(kind: 'away' | 'back', disks: string[], lang: 'he' | 'en'): string {
  const many = disks.length > 1;
  const names = quoted(disks);
  // What to do when the disk comes back under another name ("<name> 1"): the first disk's, as an example.
  const one = `"${iso(`${disks[0]} 1`)}"`;
  if (lang === 'en') {
    if (kind === 'back') return `✅ ${many ? 'The library disks' : 'The library disk'} ${names} ${many ? 'are' : 'is'} connected again, and downloads are running again.`;
    return (
      `⚠️ ${many ? 'The library disks' : 'The library disk'} ${names} ${many ? 'have' : 'has'} not been connected for 3 minutes. ` +
      `Downloads are stopped until ${many ? 'they are' : 'it is'} back; nothing was deleted. ` +
      `Connect ${many ? 'them' : 'it'} again: everything starts by itself. ` +
      `If the Mac shows ${many ? 'one' : 'it'} as ${one}, CineHarbor gives it its name back; if it cannot, Settings → Download engines says what to do.`
    );
  }
  if (kind === 'back') return `✅ ${many ? 'דיסקי הספרייה' : 'דיסק הספרייה'} ${names} ${many ? 'מחוברים' : 'מחובר'} שוב, וההורדות פועלות שוב.`;
  return (
    `⚠️ ${many ? 'דיסקי הספרייה' : 'דיסק הספרייה'} ${names} ${many ? 'לא מחוברים' : 'לא מחובר'} כבר 3 דקות. ` +
    `ההורדות עצורות עד ש${many ? 'הם יחזרו' : 'הוא יחזור'}; שום דבר לא נמחק. ` +
    `${many ? 'חבר אותם' : 'חבר אותו'} שוב, והכל יתחיל לבד. ` +
    `אם ה-Mac ${many ? 'מציג אחד מהם' : 'מציג אותו'} בשם ${one}, CineHarbor מחזיר לו את שמו; אם זה לא מצליח, בהגדרות ← מנועי ההורדה כתוב מה לעשות.`
  );
}

type Parts = { stack: Pick<StackManager, 'missingDisks' | 'phaseNow'>; settings: SettingsStore; state: StateStore };

/**
 * One run. `problems`: the "Problems" switch of the Telegram card. With it off nothing is sent, but the run still
 * remembers what it would have told, so nothing goes out late or twice when it is on again (as the health alerts do).
 */
export function runDiskAway(d: Parts, send: (text: string) => void, problems: () => boolean, now = Date.now()): void {
  const st = d.settings.get();
  if (!st.setupComplete) return;
  const library = [st.libraryRoot, ...(st.libraryDisks ?? []).map((x) => x.root)].filter((r): r is string => !!r).map((r) => r.split('/')[2] ?? r);
  const seen: DiskAwaySeen = { missing: d.stack.missingDisks(), ready: d.stack.phaseNow() === 'ready', library };
  const before = d.state.get<DiskAwayRecord>(DISK_AWAY_KEY);
  const step = diskAwayStep(before, seen, now);
  // Saved first (rule 1), in the same step as the send: no await in between, so neither is done without the other.
  // (Only a change is written: the run comes every minute.)
  if (JSON.stringify(step.next) !== JSON.stringify(before)) d.state.set(DISK_AWAY_KEY, step.next);
  if (step.send && problems()) send(diskAwayText(step.send.kind, step.send.disks, st.language === 'en' ? 'en' : 'he'));
}

export function startDiskAwayAlerts(d: Parts, send: (text: string) => void, { problems = () => true, log = (_m: string) => {} }: { problems?: () => boolean; log?: (m: string) => void } = {}): () => void {
  const run = () => {
    try {
      runDiskAway(d, send, problems);
    } catch (e) {
      log(`Disk away alert: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const id = setInterval(run, TICK_MS);
  id.unref?.();
  return () => clearInterval(id);
}
